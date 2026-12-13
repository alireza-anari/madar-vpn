import test from 'node:test';
import assert from 'node:assert/strict';
import {parseNodeAdd,parseRouteAdd,enrollNode,addRoute,nodeStatusPresentation} from '../src/node-admin.mjs';
test('node enroll input rejects shell, oversized and missing capacities',()=>{
  assert.deepEqual(parseNodeAdd('/node_add eu_01|aws|eu|20|500'),{
    id:'eu_01',provider:'aws',region:'eu',userLimit:20,byteLimit:500*1073741824
  });
  assert.equal(parseNodeAdd('/node_add ../../root|a|b|1|50'),null);
  assert.equal(parseNodeAdd('/node_add node|a|b|0|50'),null);
  assert.equal(parseNodeAdd('/node_add node|a|b|2|0'),null);
  assert.equal(parseNodeAdd('/node_add node|a|b|20|200001'),null);
  assert.equal(parseNodeAdd('/node_add node|a|b|20|1; rm -rf /'),null);
});
test('only explicit Reality or valid TLS/WSS route configurations pass',()=>{
  assert.deepEqual(parseRouteAdd('/node_route eu_01|reality|443'),{
    nodeId:'eu_01',transport:'reality',port:443,
    hostname:null,path:null,id:'eu_01_reality',operatorHint:null
  });
  assert.deepEqual(parseRouteAdd('/node_route eu_01|wss|8443|vpn.example.com|/ws'),{
    nodeId:'eu_01',transport:'wss',port:8443,
    hostname:'vpn.example.com',path:'/ws',id:'eu_01_wss',operatorHint:null
  });
  assert.deepEqual(parseRouteAdd('/node_route eu_01|reality|443|mci'),{
    nodeId:'eu_01',transport:'reality',port:443,
    hostname:null,path:null,id:'eu_01_reality_mci',operatorHint:'mci',
  });
  assert.deepEqual(parseRouteAdd('/node_route eu_01|reality|8443|irancell'),{
    nodeId:'eu_01',transport:'reality',port:8443,
    hostname:null,path:null,id:'eu_01_reality_irancell',operatorHint:'irancell',
  });
  assert.equal(parseRouteAdd('/node_route eu_01|reality|443|unknown'),null);
  assert.equal(parseRouteAdd('/node_route eu_01|wss|443|not valid|/ws'),null);
  assert.equal(parseRouteAdd('/node_route eu_01|wss|443|vpn.example.com|/a?b'),null);
  assert.equal(parseRouteAdd('/node_route eu_01|hysteria2|443'),null);
});
test('node admin input never runs an arbitrary shell process',async()=>{
  const db={batch(stmts) {
    assert.equal(stmts.length,2);
    return Promise.resolve([{meta:{changes:1}},{meta:{changes:1}}]);
  },prepare(sql) {
    assert.match(sql,/^(INSERT INTO nodes|INSERT INTO audit_events)/);
    return {bind(...x){return {sql,params:x};}};
  }};
  const res=await enrollNode(db,'123','/node_add node_01|aws|eu|10|50');
  assert.match(res.text,/ثبت شد، اما هنوز آماده استفاده نیست/);
});

test('second Reality carrier is a draft variant of one parent, not another route allocation',async()=>{
  const statements=[];
  const db={
    prepare(sql) {
      return {bind(...args) {
        statements.push({sql,args});
        return {
          first:async()=>{
            if(sql.includes('FROM nodes WHERE'))return {
              id:'eu_01',lifecycle:'provisioning',desired_revision:3,
            };
            if(sql.includes('FROM routes r JOIN route_endpoints re'))return {
              id:'eu_01_reality',host:'vpn.example.com',
              server_name:'www.cloudflare.com',
              reality_public_key:'A'.repeat(43),reality_short_id:'abcd',
            };
            return null;
          },
        };
      }};
    },
    batch:async q=>{assert.equal(q.length,3);return []},
  };
  const result=await addRoute(db,'123','/node_route eu_01|reality|443|mci');
  assert.match(result.text,/به‌صورت پیش‌نویس ثبت شد/);
  assert.ok(statements.some(x=>x.sql.includes('INSERT INTO route_carrier_variants')));
  assert.ok(!statements.some(x=>x.sql.includes('INSERT INTO routes(')));
});
test('operator variant refuses missing parent instead of faking a ready route',async()=>{
  let batchCalled=false;
  const db={prepare(sql) {
    return {bind(){return {first:async()=>sql.includes('FROM nodes WHERE')?
      {id:'eu_01',lifecycle:'provisioning',desired_revision:3}:null}}};
  },batch(){batchCalled=true;throw Error('must not write')}};
  const result=await addRoute(db,'123','/node_route eu_01|reality|8443|irancell');
  assert.match(result.text,/اطلاعات عمومی مسیر اصلی REALITY کامل نیست/);
  assert.equal(batchCalled,false);
});

test('installed provisioning nodes are shown as ready for field testing, never as ready for sale',()=>{
  assert.deepEqual(nodeStatusPresentation('provisioning','installed'),{
    label:'آماده آزمون',symbol:'🧪'
  });
  assert.deepEqual(nodeStatusPresentation('provisioning','dispatched'),{
    label:'در حال آماده‌سازی',symbol:'🟠'
  });
  assert.deepEqual(nodeStatusPresentation('ready','installed'),{
    label:'سلامت تأیید نشده',symbol:'🟠'
  });
  assert.deepEqual(nodeStatusPresentation('degraded','installed'),{
    label:'نیازمند بررسی',symbol:'🟠'
  });
});

test('field-ready node with stale signed runtime health must not appear connected',()=>{
  const now=1800000000000;
  const base={acked_revision:1,desired_revision:1,revision:1,xray_healthy:1,stats_healthy:1};
  assert.deepEqual(nodeStatusPresentation('ready','installed',
    {...base,observed_ms:now-58*60*1000},now),{
      label:'سلامت تأیید نشده',symbol:'🟠'
  });
  assert.deepEqual(nodeStatusPresentation('ready','installed',
    {...base,observed_ms:now-1000},now),{
      label:'آماده',symbol:'🟢'
  });
  assert.deepEqual(nodeStatusPresentation('ready','installed',
    {...base,observed_ms:now-1000,stats_healthy:0},now),{
      label:'سلامت تأیید نشده',symbol:'🟠'
  });
  // Stale health never undoes the carrier field acceptance in the database.
  assert.deepEqual(nodeStatusPresentation('provisioning','installed',
    {...base,observed_ms:now-999999},now),{
      label:'آماده آزمون',symbol:'🧪'
  });
});

import {DatabaseSync} from 'node:sqlite';
import {nodeOverview} from '../src/node-admin.mjs';

test('overview separates stale, absent and unacknowledged health from a healthy peer',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE nodes(id TEXT,provider TEXT,region TEXT,lifecycle TEXT,
    desired_revision INTEGER,acked_revision INTEGER,created_at INTEGER);
    CREATE TABLE node_health(node_id TEXT,revision INTEGER,observed_ms INTEGER,
      xray_healthy INTEGER,stats_healthy INTEGER);
    CREATE TABLE node_bootstrap_jobs(node_id TEXT,state TEXT);`);
  const now=Date.now();
  for(const id of ['healthy','stale','absent','pending']){
    db.prepare("INSERT INTO nodes VALUES(?,'test','eu','ready',1,?,1)").run(id,id==='pending'?0:1);
    if(id!=='absent')db.prepare('INSERT INTO node_health VALUES(?,1,?,1,1)').run(id,now-(id==='stale'?601000:100));
  }
  let queries=0;
  const d1={prepare(sql){
    queries++;
    const stmt=db.prepare(sql);
    return {first:()=>stmt.get(),bind:(...args)=>({all:()=>({results:stmt.all(...args)})})};
  }};
  const labels=async filter=>(await nodeOverview(d1,{filter})).replyMarkup.inline_keyboard.flat()
    .filter(b=>b.callback_data?.startsWith('v2:admin:node:view:')).map(b=>b.text).join(' ');
  assert.match(await labels('ready'),/🟢 healthy/);
  assert.equal(queries,2);
  assert.doesNotMatch(await labels('ready'),/absent|stale|pending/);
  const review=await labels('attention');
  for(const id of ['absent','stale','pending'])assert.ok(review.includes('🟠 '+id));
  assert.doesNotMatch(review,/healthy/);
});
