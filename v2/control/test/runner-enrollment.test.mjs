import test from 'node:test';
import assert from 'node:assert/strict';
import {authenticateOwner,validateConnection,validEnvelope,enrollmentApi,runnerApi,githubExecutorReady,dispatchGithubJob} from '../src/runner-enrollment.mjs';
import worker from '../src/index.mjs';
import {issueTrialLink,getTrialFeed} from '../src/node-auto.mjs';
import {DatabaseSync} from 'node:sqlite';
import {readdirSync,readFileSync} from 'node:fs';

async function initData(token,user,now,extra=[]) {
  const p=new URLSearchParams([['auth_date',String(now)],['user',JSON.stringify({id:user})],...extra]);
  const enc=new TextEncoder();
  const sign=async(k,v)=>new Uint8Array(await crypto.subtle.sign('HMAC',await crypto.subtle.importKey('raw',k,{name:'HMAC',hash:'SHA-256'},false,['sign']),enc.encode(v)));
  const key=await sign(enc.encode('WebAppData'),token);
  const sig=await sign(key,[...p].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>k+'='+v).join('\n'));
  p.set('hash',Array.from(sig,x=>x.toString(16).padStart(2,'0')).join(''));
  return p.toString();
}
test('Mini App accepts only the signed current owner, not forged, expired or duplicate data',async()=>{
  const env={BOT_TOKEN:'test-token',ADMIN_TELEGRAM_IDS:'123'};
  const raw=await initData(env.BOT_TOKEN,123,1000);
  assert.equal(await authenticateOwner(raw,env,1000000),'123');
  assert.equal(await authenticateOwner(raw.replace('1000','1001'),env,1000000),null);
  assert.equal(await authenticateOwner(raw,env,2000000),null);
  assert.equal(await authenticateOwner(raw,env,900000),null);
  assert.equal(await authenticateOwner(await initData(env.BOT_TOKEN,456,1000),env,1000000),null);
  assert.equal(await authenticateOwner(raw+'&auth_date=1000',env,1000000),null);
});
test('fresh AWS connection validation rejects shell injection and private targets',()=>{
  const good={nodeId:'test-aws01',provider:'aws',region:'eu-north-1',userLimit:20,capacityGb:500,ip:'8.8.8.8',port:22,username:'root'};
  assert.equal(validateConnection(good).mode,'fresh');
  assert.equal(validateConnection({...good,nodeId:'webdade6'}).nodeId,'webdade6');
  assert.equal(validateConnection({...good,nodeId:'aws-eu_1'}).nodeId,'aws-eu_1');
  assert.equal(validateConnection({...good,nodeId:'PROD-main'}),null);
  assert.equal(validateConnection({...good,nodeId:'bad.name'}),null);
  assert.equal(validateConnection({...good,nodeId:'bad name'}),null);
  assert.equal(validateConnection({...good,nodeId:'node1'}),null);
  assert.equal(validateConnection({...good,ip:'1.1.1.1'}).mode,'fresh');
  for(const diff of [{ip:'127.0.0.1'},{username:'root;id'},{port:0},{nodeId:'node1'},{provider:'x;id'},{capacityGb:0}])
    assert.equal(validateConnection({...good,...diff}),null);
});
test('credential envelope permits bounded ciphertext only, never plaintext secrets',()=>{
  assert.equal(validEnvelope({method:'password',password:'canary'}),false);
  assert.equal(validEnvelope({v:1,key:'A'.repeat(512),iv:'A'.repeat(16),data:'A'.repeat(64)}),true);
  assert.equal(validEnvelope({v:1,key:'A'.repeat(512),iv:'A'.repeat(16),data:'A'.repeat(64),password:'canary'}),false);
});

// Actual SQLite exercises claims and uniqueness; only the remote D1 transport is adapted.
function database(){
  const db=new DatabaseSync(':memory:');
  for(const f of readdirSync(new URL('../migrations/',import.meta.url)).sort())db.exec(readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'));
  const adapt=(sql,args=[])=>({bind(...a){return adapt(sql,a);},async first(){return db.prepare(sql).get(...args)??null;},async all(){return {results:db.prepare(sql).all(...args)};},async run(){return {meta:db.prepare(sql).run(...args)};},sql,args});
  return {prepare:sql=>adapt(sql),async batch(statements){db.exec('BEGIN');try{const out=[];for(const s of statements)out.push(await s.run());db.exec('COMMIT');return out;}catch(e){db.exec('ROLLBACK');throw e;}},close:()=>db.close()};
}
test('real enrollment queue binds owner, fingerprint and ciphertext, signs leases, and refuses stale reports',async()=>{
  const DB=database(),now=1000000;
  const env={DB,BOT_TOKEN:'test-token',ADMIN_TELEGRAM_IDS:'123,456',RUNNER_ENROLLMENT_ENABLED:'true',V2_EXECUTOR_BACKEND:'resident',RUNNER_SERVICE_SECRET:'s'.repeat(48),RUNNER_PUBLIC_KEY:'{}'};
  const owner=await initData(env.BOT_TOKEN,123,1000),other=await initData(env.BOT_TOKEN,456,1000);
  const admin=(path,b,auth=owner,time=now)=>enrollmentApi(new Request('https://v2/api/enrollment/'+path,{method:b?'POST':'GET',headers:{'x-telegram-init-data':auth,'content-type':'application/json'},...(b?{body:JSON.stringify(b)}:{})}),env,time);
  const run=(path,b,time=now,secret=env.RUNNER_SERVICE_SECRET)=>runnerApi(new Request('https://v2/api/runner/'+path,{method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify(b)}),env,time);
  assert.equal((await admin('session')).status,503);
  assert.equal((await run('lease',{runnerId:'existing-host-v2'},now,'bad')).status,401);
  await run('lease',{runnerId:'existing-host-v2'});
  assert.equal((await admin('session')).status,200);
  const spec={nodeId:'test-new01',provider:'aws',region:'eu-north-1',userLimit:20,capacityGb:500,ip:'8.8.8.8',port:22,username:'root'};
  const {id}=await (await admin('probe',spec)).json();
  assert.ok(id);
  assert.equal((await admin('probe',spec)).status,409);
  assert.equal((await admin('jobs/'+id,null,other)).status,404);
  const signed=await (await run('lease',{runnerId:'existing-host-v2'})).json();
  const k=await crypto.subtle.importKey('raw',new TextEncoder().encode(env.RUNNER_SERVICE_SECRET),{name:'HMAC',hash:'SHA-256'},false,['verify']);
  assert.equal(await crypto.subtle.verify('HMAC',k,Uint8Array.from(signed.signature.match(/../g),x=>parseInt(x,16)),new TextEncoder().encode(signed.payload)),true);
  const job=JSON.parse(signed.payload),fp='SHA256:'+'a'.repeat(43);
  assert.equal(job.kind,'probe');
  assert.equal((await run('report',{id,leaseId:'wrong',state:'ready',details:{fingerprint:fp}})).status,409);
  assert.equal((await run('report',{id,leaseId:job.leaseId,state:'ready',details:{fingerprint:fp}})).status,200);
  assert.equal((await run('report',{id,leaseId:job.leaseId,state:'failed'})).status,409);
  const install={probeId:id,trust:true,fingerprint:fp,envelope:{v:1,key:'A'.repeat(512),iv:'A'.repeat(16),data:'A'.repeat(64)}};
  assert.equal((await admin('install',{...install,fingerprint:'SHA256:'+'b'.repeat(43)})).status,409);
  const created=await (await admin('install',install)).json();assert.ok(created.id);
  assert.equal((await (await admin('install',install)).json()).id,created.id);
  const leased=JSON.parse((await (await run('lease',{runnerId:'existing-host-v2'})).json()).payload);
  assert.equal(leased.kind,'v2-install');assert.equal(leased.hostFingerprint,fp);
  assert.equal(JSON.parse(leased.encryptedCredentials).v,1);
  assert.equal((await run('renew',{id:created.id,leaseId:leased.leaseId},now+91000)).status,409);
  const row=await DB.prepare('SELECT state,encrypted_credentials FROM v2_runner_jobs WHERE id=?').bind(created.id).first();
  assert.equal(row.state,'failed');assert.equal(row.encrypted_credentials,null);
  DB.close();
});
test('successful install metadata and queue completion are atomic and a repeated report is acknowledged',async()=>{
  const DB=database(),now=1000000;
  const env={DB,BOT_TOKEN:'t',ADMIN_TELEGRAM_IDS:'123',RUNNER_ENROLLMENT_ENABLED:'true',RUNNER_SERVICE_SECRET:'s'.repeat(48),SUBSCRIPTION_CREDENTIAL_KEY:'A'.repeat(43)};
  const id='12345678-1234-4123-8123-123456789012',spec={nodeId:'test-new01',ip:'8.8.8.8',mode:'fresh'};
  await DB.prepare("INSERT INTO nodes(id,provider,region,lifecycle,user_limit,byte_limit) VALUES('test-new01','aws','eu-north-1','enrolling',20,500)").run();
  await DB.prepare("INSERT INTO node_bootstrap_jobs(id,node_id,ip,owner_id,mode,state,created_ms,updated_ms) VALUES(?,'test-new01','8.8.8.8','123','fresh','dispatching',?,?)").bind(id,now,now).run();
  await DB.prepare("INSERT INTO v2_runner_jobs(id,owner_id,kind,spec_json,state,lease_id,lease_until_ms,created_ms,expires_ms,encrypted_credentials) VALUES(?,'123','v2-install',?,'leased','lease',?,?,?,'ciphertext')").bind(id,JSON.stringify(spec),now+90000,now,now+900000).run();
  const b={id,leaseId:'lease',state:'ready',details:{public_key:'a'.repeat(43),short_id:'aabb',server_name:'www.cloudflare.com',uuid:'12345678-1234-4123-8123-123456789012'}};
  const req=()=>new Request('https://v2/api/runner/report',{method:'POST',headers:{authorization:'Bearer '+env.RUNNER_SERVICE_SECRET,'content-type':'application/json'},body:JSON.stringify(b)});
  const originalBatch=DB.batch.bind(DB);let includesCompletion=false;
  DB.batch=async statements=>{includesCompletion=statements.some(s=>s.sql.includes('UPDATE v2_runner_jobs'));return originalBatch(statements);};
  assert.equal((await runnerApi(req(),env,now)).status,200);
  assert.equal(includesCompletion,true);
  assert.equal((await runnerApi(req(),env,now+1000)).status,200);
  assert.equal((await DB.prepare('SELECT state FROM v2_runner_jobs WHERE id=?').bind(id).first()).state,'ready');
  assert.equal((await DB.prepare('SELECT encrypted_credentials FROM v2_runner_jobs WHERE id=?').bind(id).first()).encrypted_credentials,null);
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM routes').first()).n,1);
  // Exercise installed metadata -> encrypted UUID -> owner trial token ->
  // two real feed profiles against SQLite, without publishing a sale route.
  env.SUBSCRIPTION_PUBLIC_ORIGIN='https://v2.example.com';
  assert.equal(await issueTrialLink(env,'456',spec.nodeId,now),null);
  const link=await issueTrialLink(env,'123',spec.nodeId,now);
  const feed=await getTrialFeed(new Request(link),env,now);
  assert.equal(feed.status,200);
  const profiles=atob(await feed.text()).trim().split('\n');
  assert.equal(profiles.length,2);
  assert.ok(profiles.some(x=>x.includes('@8.8.8.8:443?')));
  assert.ok(profiles.some(x=>x.includes('@8.8.8.8:8443?')));
  assert.ok(profiles.every(x=>x.startsWith('vless://'+b.details.uuid+'@')));
  assert.equal((await getTrialFeed(new Request(link),env,now+3600001)).status,403);
  assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM route_carrier_variants WHERE published=1 OR verified_ms IS NOT NULL").first()).n,0);
  DB.close();
});
test('Worker serves the secure form and denies unauthenticated enrollment and runner requests',async()=>{
  const page=await worker.fetch(new Request('https://v2/enroll'),{},{});
  assert.equal(page.status,200);assert.match(page.headers.get('content-type'),/text\/html/);
  assert.match(await page.text(),/crypto.subtle.encrypt/);
  const env={DB:database(),RUNNER_ENROLLMENT_ENABLED:'true'};
  assert.equal((await worker.fetch(new Request('https://v2/api/enrollment/session'),env,{})).status,401);
  assert.equal((await worker.fetch(new Request('https://v2/api/runner/lease',{method:'POST'}),env,{})).status,401);
  env.DB.close();
});

// GitHub workflow dispatch is fixed to this repository/branch and requires a
// separately configured V2 public key. V1 transport remains the default.
test('on-demand executor fails closed, dispatches only a specific signed job and does not need presence',async()=>{
  const DB=database(),now=1000000;
  const env={DB,BOT_TOKEN:'test-token',ADMIN_TELEGRAM_IDS:'123',
    RUNNER_ENROLLMENT_ENABLED:'true',V2_EXECUTOR_BACKEND:'github-actions',
    RUNNER_SERVICE_SECRET:'s'.repeat(48),
    GITHUB_ACTIONS_DISPATCH_TOKEN:'g'.repeat(48),
    RUNNER_PUBLIC_KEY:JSON.stringify({kty:'RSA',kid:'madar-v2-github-actions',alg:'RSA-OAEP-256',e:'AQAB',n:'A'.repeat(342)})};
  const owner=await initData(env.BOT_TOKEN,123,1000);
  const req=(path,b)=>new Request('https://v2/api/enrollment/'+path,{method:b?'POST':'GET',
    headers:{'x-telegram-init-data':owner,'content-type':'application/json'},
    ...(b?{body:JSON.stringify(b)}:{})});
  assert.equal(githubExecutorReady(env),true);
  assert.equal((await enrollmentApi(req('session'),env,now)).status,200);
  assert.equal(githubExecutorReady({...env,GITHUB_ACTIONS_DISPATCH_TOKEN:''}),false);
  assert.equal(githubExecutorReady({...env,RUNNER_PUBLIC_KEY:'{}'}),false);
  assert.equal((await enrollmentApi(req('session'),{...env,GITHUB_ACTIONS_DISPATCH_TOKEN:''},now)).status,503);
  let dispatched=[];
  const dispatch=async(_env,id)=>{dispatched.push(id);return true};
  const spec={nodeId:'test-aws01',provider:'aws',region:'eu-north-1',userLimit:20,capacityGb:50,ip:'8.8.8.8',port:22,username:'root'};
  const probe=await enrollmentApi(req('probe',spec),env,now,dispatch);
  assert.equal(probe.status,200);
  const {id}=await probe.json();
  assert.deepEqual(dispatched,[id]);
  const runner=b=>runnerApi(new Request('https://v2/api/runner/lease',{method:'POST',
    headers:{'authorization':'Bearer '+env.RUNNER_SERVICE_SECRET,'content-type':'application/json'},
    body:JSON.stringify(b)}),env,now);
  assert.equal((await runner({runnerId:'old-runner',jobId:id})).status,403);
  assert.equal((await runner({runnerId:'v2-github-actions'})).status,403);
  const wrong=JSON.parse((await (await runner({runnerId:'v2-github-actions',jobId:crypto.randomUUID()})).json()).payload);
  assert.equal(wrong,null);
  const job=JSON.parse((await (await runner({runnerId:'v2-github-actions',jobId:id})).json()).payload);
  assert.equal(job.id,id);
  DB.close();
});
test('on-demand dispatcher uses only the fixed V2 workflow and reports rejection',async()=>{
  const env={V2_EXECUTOR_BACKEND:'github-actions',GITHUB_ACTIONS_DISPATCH_TOKEN:'g'.repeat(48),
    RUNNER_SERVICE_SECRET:'s'.repeat(48),RUNNER_PUBLIC_KEY:JSON.stringify({kty:'RSA',kid:'madar-v2-github-actions',alg:'RSA-OAEP-256',e:'AQAB',n:'A'.repeat(342)})};
  const id='12345678-1234-4123-8123-123456789012';
  const calls=[];
  const success=await dispatchGithubJob(env,id,async(url,opts)=>{calls.push({url,opts});return {status:204}});
  assert.equal(success,true);
  assert.equal(calls.length,1);
  assert.match(calls[0].url,/v2-on-demand-executor\.yml\/dispatches$/);
  assert.deepEqual(JSON.parse(calls[0].opts.body).inputs,{job_id:id});
  assert.equal(calls[0].opts.headers.authorization,'Bearer '+env.GITHUB_ACTIONS_DISPATCH_TOKEN);
  assert.equal(await dispatchGithubJob(env,'bad-job-id',async()=>{throw Error('called')}),false);
  assert.equal(await dispatchGithubJob(env,id,async()=>({status:403})),false);
});

// No installation job must be left pending after an Actions API rejection.
test('failed GitHub Actions dispatch is terminal and blocks installation',async()=>{
  const DB=database(),now=1000000;
  const env={DB,BOT_TOKEN:'t',ADMIN_TELEGRAM_IDS:'123',RUNNER_ENROLLMENT_ENABLED:'true',
    V2_EXECUTOR_BACKEND:'github-actions',RUNNER_SERVICE_SECRET:'s'.repeat(48),
    GITHUB_ACTIONS_DISPATCH_TOKEN:'g'.repeat(48),
    RUNNER_PUBLIC_KEY:JSON.stringify({kid:'madar-v2-github-actions',kty:'RSA',alg:'RSA-OAEP-256',e:'AQAB',n:'A'.repeat(342)})};
  const owner=await initData(env.BOT_TOKEN,123,1000);
  const req=b=>new Request('https://v2/api/enrollment/probe',{method:'POST',
    headers:{'x-telegram-init-data':owner,'content-type':'application/json'},body:JSON.stringify(b)});
  const spec={nodeId:'test-aws01',provider:'aws',region:'eu-north-1',userLimit:2,
    capacityGb:5,ip:'8.8.8.8',port:22,username:'root'};
  const accepted=await enrollmentApi(req(spec),env,now,async()=>true);
  assert.equal(accepted.status,200);
  const first=await accepted.json();
  await DB.prepare("UPDATE v2_runner_jobs SET state='failed' WHERE id=?").bind(first.id).run();
  const rejected=await enrollmentApi(req(spec),env,now,async()=>false);
  assert.equal(rejected.status,503);
  const row=await DB.prepare("SELECT state,safe_code FROM v2_runner_jobs WHERE safe_code='EXECUTOR_DISPATCH_FAILED'").first();
  assert.equal(row.state,'failed');
  assert.equal(row.safe_code,'EXECUTOR_DISPATCH_FAILED');
  DB.close();
});

// Reopening the form returns the owner's last job and no sensitive material.
test('reopened enrollment form recovers own queued job without leaking credentials',async()=>{
  const DB=database(),now=1000000,secret='s'.repeat(48);
  const env={DB,BOT_TOKEN:'t',ADMIN_TELEGRAM_IDS:'123,456',RUNNER_ENROLLMENT_ENABLED:'true',
    V2_EXECUTOR_BACKEND:'github-actions',RUNNER_SERVICE_SECRET:secret,
    GITHUB_ACTIONS_DISPATCH_TOKEN:'g'.repeat(48),
    RUNNER_PUBLIC_KEY:JSON.stringify({kid:'madar-v2-github-actions',kty:'RSA',alg:'RSA-OAEP-256',e:'AQAB',n:'A'.repeat(342)})};
  const owner=await initData('t',123,1000),other=await initData('t',456,1000);
  const admin=(auth,path,b)=>enrollmentApi(new Request('https://v2/api/enrollment/'+path,{
    method:b?'POST':'GET',headers:{'x-telegram-init-data':auth,'content-type':'application/json'},
    ...(b?{body:JSON.stringify(b)}:{})}),env,now,async()=>true);
  const spec={nodeId:'test-aws01',provider:'aws',region:'eu-north-1',ip:'8.8.8.8',
    port:22,username:'root',userLimit:5,capacityGb:20};
  const created=await (await admin(owner,'probe',spec)).json();
  assert.equal((await (await admin(other,'recent')).json()).job,null);
  const response=await admin(owner,'recent');
  assert.equal(response.status,200);
  const recent=(await response.json()).job;
  assert.equal(recent.id,created.id);
  assert.equal(recent.state,'queued');
  assert.deepEqual(recent.spec,spec);
  assert.equal(JSON.stringify(recent).includes(secret),false);
  assert.equal(Object.hasOwn(recent,'encrypted_credentials'),false);
  const abort=()=>runnerApi(new Request('https://v2/api/runner/abort-queued',{
    method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
    body:JSON.stringify({runnerId:'v2-github-actions',jobId:created.id})}),env,now);
  assert.equal((await abort()).status,200);
  assert.equal((await (await admin(owner,'recent')).json()).job.safe_code,'EXECUTOR_FAILED');
  DB.close();
});

test('GitHub executor can verify its shared service secret without leasing a job',async()=>{
  const DB=database(),secret='s'.repeat(48);
  const env={DB,RUNNER_ENROLLMENT_ENABLED:'true',V2_EXECUTOR_BACKEND:'github-actions',RUNNER_SERVICE_SECRET:secret};
  const request=value=>new Request('https://v2/api/runner/verify',{method:'POST',
    headers:{authorization:'Bearer '+value,'content-type':'application/json'},body:'{}'});
  assert.equal((await runnerApi(request(secret),env)).status,200);
  assert.equal((await runnerApi(request('x'.repeat(48)),env)).status,401);
  DB.close();
});

test('failed SSH probe returns allowlisted safe code and never reflects arbitrary runner strings',async()=>{
  const DB=database(),now=1000000,secret='s'.repeat(48);
  const env={DB,RUNNER_ENROLLMENT_ENABLED:'true',RUNNER_SERVICE_SECRET:secret};
  const id=crypto.randomUUID(),lease=crypto.randomUUID();
  const spec={nodeId:'test-aws01',provider:'aws',region:'eu-north-1',ip:'8.8.8.8',port:22,username:'ubuntu',userLimit:10,capacityGb:20,mode:'fresh'};
  await DB.prepare("INSERT INTO v2_runner_jobs(id,owner_id,kind,spec_json,state,lease_id,lease_until_ms,created_ms,expires_ms) VALUES(?,'123','probe',?,'leased',?,?,?,?)").bind(id,JSON.stringify(spec),lease,now+90000,now,now+600000).run();
  const post=(safeCode,id0=id,lease0=lease)=>runnerApi(new Request('https://v2/api/runner/report',{method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify({id:id0,leaseId:lease0,state:'failed',safeCode})}),env,now);
  assert.equal((await post('SSH_TIMEOUT')).status,200);
  assert.equal((await DB.prepare('SELECT safe_code FROM v2_runner_jobs WHERE id=?').bind(id).first()).safe_code,'SSH_TIMEOUT');
  const id2=crypto.randomUUID();
  await DB.prepare("INSERT INTO v2_runner_jobs(id,owner_id,kind,spec_json,state,lease_id,lease_until_ms,created_ms,expires_ms) VALUES(?,'123','probe',?,'leased',?,?,?,?)").bind(id2,JSON.stringify(spec),lease,now+90000,now,now+600000).run();
  assert.equal((await post('secret token leaked',id2)).status,200);
  assert.equal((await DB.prepare('SELECT safe_code FROM v2_runner_jobs WHERE id=?').bind(id2).first()).safe_code,'INSTALLATION_FAILED');
  DB.close();
});

// Pairing uses only the resident runner's public key. The secret is never
// returned to the Telegram UI and V1's private key never leaves the host.
test('resident pairing requires signed owner and creates an RSA-OAEP sealed V2 config',async()=>{
  const {generateKeyPairSync,privateDecrypt,createDecipheriv,constants}=await import('node:crypto');
  const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const jwk={...publicKey.export({format:'jwk'}),alg:'RSA-OAEP-256',ext:true,key_ops:['encrypt']};
  const DB=database(),now=1000000,secret='v'.repeat(48);
  const env={DB,BOT_TOKEN:'test-token',ADMIN_TELEGRAM_IDS:'123',
    RUNNER_ENROLLMENT_ENABLED:'true',V2_EXECUTOR_BACKEND:'resident',
    RUNNER_SERVICE_SECRET:secret,RUNNER_PUBLIC_KEY:JSON.stringify(jwk)};
  const owner=await initData('test-token',123,1000);
  const request=(auth,method='POST')=>new Request('https://v2/api/enrollment/pair-runner',{
    method,headers:{'x-telegram-init-data':auth,'content-type':'application/json'},
    ...(method==='POST'?{body:'{}'}:{})});
  assert.equal((await enrollmentApi(request(''),env,now)).status,401);
  assert.equal((await enrollmentApi(request(owner,'GET'),env,now)).status,404);
  const result=await enrollmentApi(request(owner),env,now);
  assert.equal(result.status,200);
  const out=await result.json();
  assert.equal(out.status,'PAIRING_READY');
  assert.equal(JSON.stringify(out).includes(secret),false);
  const row=await DB.prepare("SELECT envelope_json,expires_ms FROM v2_runner_pairing WHERE id='existing-runner'").first();
  assert.equal(row.expires_ms,now+600000);
  const envelope=JSON.parse(row.envelope_json);
  const wrapped=privateDecrypt({key:privateKey,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},Buffer.from(envelope.key,'base64'));
  const cipher=Buffer.from(envelope.data,'base64');
  const decipher=createDecipheriv('aes-256-gcm',wrapped,Buffer.from(envelope.iv,'base64'));
  decipher.setAuthTag(cipher.subarray(-16));
  const config=JSON.parse(Buffer.concat([decipher.update(cipher.subarray(0,-16)),decipher.final()]).toString());
  assert.equal(config.serviceSecret,secret);
  assert.equal(config.runnerId,'existing-host-v2');
  assert.equal(config.privateKeyPath,'/etc/madar-v2-runner/runner-private.pem');
  assert.equal((await enrollmentApi(request(owner),{...env,V2_EXECUTOR_BACKEND:'github-actions'},now)).status,503);
  DB.close();
});

test('install reports allowlisted failure reasons without reflecting untrusted runner errors',async()=>{
  const DB=database(),now=1000000,secret='s'.repeat(48);
  const env={DB,RUNNER_ENROLLMENT_ENABLED:'true',RUNNER_SERVICE_SECRET:secret,SUBSCRIPTION_CREDENTIAL_KEY:'A'.repeat(43)};
  const spec={nodeId:'test-fail01',provider:'webdade',region:'test',ip:'8.8.8.8',port:22,username:'root',userLimit:5,capacityGb:10,mode:'fresh'};
  const make=async(id,lease,localSpec)=>DB.prepare("INSERT INTO v2_runner_jobs(id,owner_id,kind,spec_json,state,lease_id,lease_until_ms,created_ms,expires_ms) VALUES(?,'123','v2-install',?,'leased',?,?,?,?)").bind(id,JSON.stringify(localSpec),lease,now+90000,now,now+600000).run();
  const request=(id,lease,safeCode)=>new Request('https://v2/api/runner/report',{method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify({id,leaseId:lease,state:'failed',safeCode})});
  for(const [index,[sent,expected]] of [['SSH_AUTH_FAILED','SSH_AUTH_FAILED'],['REMOTE_INSTALL_FAILED','REMOTE_INSTALL_FAILED'],['REMOTE_PACKAGE_FAILED','REMOTE_PACKAGE_FAILED'],['REMOTE_BOOTSTRAP_FAILED','REMOTE_BOOTSTRAP_FAILED'],['REMOTE_DUAL_FAILED','REMOTE_DUAL_FAILED'],['REMOTE_METADATA_FAILED','REMOTE_METADATA_FAILED'],['password-secret','INSTALLATION_FAILED']].entries()){
    const id=crypto.randomUUID(),lease=crypto.randomUUID();
    const localSpec={...spec,nodeId:'test-fail0'+index};
    await make(id,lease,localSpec);
    // A real install report requires the matching bootstrap node row; the
    // allowlisted sanitization is checked using the report's safe handling.
    await DB.prepare("INSERT OR IGNORE INTO nodes(id,provider,region,lifecycle,user_limit,byte_limit,desired_revision,acked_revision) VALUES(?,'webdade','test','enrolling',5,10737418240,1,0)").bind(localSpec.nodeId).run();
    await DB.prepare("INSERT INTO node_bootstrap_jobs(id,node_id,ip,owner_id,mode,state,created_ms,updated_ms) VALUES(?,?,?,'123','fresh','dispatching',?,?)").bind(id,localSpec.nodeId,localSpec.ip,now,now).run();
    const r=await runnerApi(request(id,lease,sent),env,now);
    assert.equal(r.status,200);
    const stored=await DB.prepare('SELECT safe_code FROM v2_runner_jobs WHERE id=?').bind(id).first();
    assert.equal(stored.safe_code,expected);
  }
  DB.close();
});

// Diagnostic jobs reuse the encrypted V2 install queue, but NEVER create a
// node/bootstrap row, execute an installation, or expose SSH secrets.
test('read-only diagnosis is owner-bound to a failed install and cannot provision',async()=>{
  const DB=database(),now=1000000,secret='s'.repeat(48);
  const env={DB,BOT_TOKEN:'test-token',ADMIN_TELEGRAM_IDS:'123,456',
    RUNNER_ENROLLMENT_ENABLED:'true',V2_EXECUTOR_BACKEND:'github-actions',
    RUNNER_SERVICE_SECRET:secret,GITHUB_ACTIONS_DISPATCH_TOKEN:'g'.repeat(48),
    RUNNER_PUBLIC_KEY:JSON.stringify({kid:'madar-v2-github-actions',kty:'RSA',alg:'RSA-OAEP-256',e:'AQAB',n:'A'.repeat(512)})};
  const owner=await initData('test-token',123,1000),other=await initData('test-token',456,1000);
  const id=crypto.randomUUID(),fp='SHA256:'+'a'.repeat(43);
  const spec={nodeId:'test-webdade2',provider:'webdade',region:'test',ip:'8.8.8.8',port:22,username:'root',userLimit:5,capacityGb:10,mode:'fresh'};
  await DB.prepare("INSERT INTO v2_runner_jobs(id,owner_id,kind,spec_json,fingerprint,state,created_ms,expires_ms) VALUES(?,'123','v2-install',?,?,'failed',?,?)")
    .bind(id,JSON.stringify(spec),fp,now-1000,now+200000).run();
  const body={failedInstallId:id,trust:true,fingerprint:fp,envelope:{v:1,key:'A'.repeat(512),iv:'A'.repeat(16),data:'A'.repeat(64)}};
  const req=(auth,data)=>new Request('https://v2/api/enrollment/diagnose',{method:'POST',headers:{'x-telegram-init-data':auth,'content-type':'application/json'},body:JSON.stringify(data)});
  assert.equal((await enrollmentApi(req(other,body),env,now,async()=>true)).status,409);
  assert.equal((await enrollmentApi(req(owner,{...body,fingerprint:'SHA256:'+'b'.repeat(43)}),env,now,async()=>true)).status,409);
  const response=await enrollmentApi(req(owner,body),env,now,async()=>true);
  assert.equal(response.status,200);
  const diagId=(await response.json()).id;
  const rows=(await DB.prepare('SELECT * FROM v2_runner_jobs WHERE id=?').bind(diagId).all()).results;
  assert.equal(rows.length,1);
  assert.equal(JSON.parse(rows[0].spec_json).diagnostic,true);
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM node_bootstrap_jobs').first()).n,0);
  const run=(action,body)=>runnerApi(new Request('https://v2/api/runner/'+action,{method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify(body)}),env,now);
  const signed=await (await run('lease',{runnerId:'v2-github-actions',jobId:diagId})).json();
  const job=JSON.parse(signed.payload);
  assert.equal(job.diagnostic,true);
  assert.equal(job.kind,'v2-install');
  const report=await run('report',{id:diagId,leaseId:job.leaseId,state:'ready',safeCode:'DIAG_EXISTING_VPN'});
  assert.equal(report.status,200);
  const stored=await DB.prepare('SELECT state,safe_code,encrypted_credentials FROM v2_runner_jobs WHERE id=?').bind(diagId).first();
  assert.equal(stored.state,'ready');
  assert.equal(stored.safe_code,'DIAG_EXISTING_VPN');
  assert.equal(stored.encrypted_credentials,null);
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM node_bootstrap_jobs').first()).n,0);
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM nodes').first()).n,0);
  DB.close();
});

test('failed install remains discoverable after new probe, cleanup requires a clean owner-bound diagnostic',async()=>{
  const DB=database(),now=1000000,secret='s'.repeat(48);
  const env={DB,BOT_TOKEN:'test-token',ADMIN_TELEGRAM_IDS:'123,456',
    RUNNER_ENROLLMENT_ENABLED:'true',V2_EXECUTOR_BACKEND:'github-actions',
    RUNNER_SERVICE_SECRET:secret,GITHUB_ACTIONS_DISPATCH_TOKEN:'g'.repeat(48),
    RUNNER_PUBLIC_KEY:JSON.stringify({kid:'madar-v2-github-actions',
      kty:'RSA',alg:'RSA-OAEP-256',e:'AQAB',n:'A'.repeat(512)})};
  const owner=await initData('test-token',123,1000);
  const other=await initData('test-token',456,1000);
  const api=(path,data,auth=owner)=>enrollmentApi(new Request('https://v2/api/enrollment/'+path,{
    method:data?'POST':'GET',
    headers:{'x-telegram-init-data':auth,'content-type':'application/json'},
    ...(data?{body:JSON.stringify(data)}:{})
  }),env,now,async()=>true);
  const id=crypto.randomUUID(),probeId=crypto.randomUUID(),fp='SHA256:'+'a'.repeat(43);
  const old={nodeId:'test-aws01',provider:'aws',region:'eu-north-1',ip:'8.8.8.8',
    port:22,username:'root',userLimit:20,capacityGb:500,mode:'fresh'};
  const latest={...old,username:'ubuntu'};
  await DB.prepare("INSERT INTO nodes(id,provider,region,lifecycle,user_limit,byte_limit) VALUES(?,'aws','eu-north-1','enrolling',20,536870912000)").bind(old.nodeId).run();
  await DB.prepare("INSERT INTO node_bootstrap_jobs(id,node_id,ip,owner_id,mode,state,created_ms,updated_ms) VALUES(?,?,?,'123','fresh','failed',?,?)")
    .bind(id,old.nodeId,old.ip,now-1000,now-500).run();
  await DB.prepare("INSERT INTO v2_runner_jobs(id,owner_id,kind,spec_json,fingerprint,state,safe_code,created_ms,expires_ms) VALUES(?,'123','v2-install',?,?,'failed','REMOTE_INSTALL_FAILED',?,?)")
    .bind(id,JSON.stringify(old),fp,now-1000,now+900000).run();
  await DB.prepare("INSERT INTO v2_runner_jobs(id,owner_id,kind,spec_json,fingerprint,state,safe_code,created_ms,expires_ms) VALUES(?,'123','probe',?,?,'ready','OK',?,?)")
    .bind(probeId,JSON.stringify(latest),fp,now-500,now+600000).run();
  const recent=await (await api('recent')).json();
  assert.equal(recent.job.id,probeId);
  assert.equal(recent.failedInstall.id,id);
  assert.equal(recent.failedInstall.safe_code,'REMOTE_INSTALL_FAILED');
  assert.equal(JSON.stringify(recent).includes('encrypted_credentials'),false);
  assert.equal((await (await api('recent',null,other)).json()).failedInstall,null);
  const envelope={v:1,key:'A'.repeat(512),iv:'A'.repeat(16),data:'A'.repeat(64)};
  const start=await api('install',{probeId,trust:true,fingerprint:fp,envelope});
  assert.equal(start.status,409);
  assert.equal((await start.json()).error,'NODE_ALREADY_EXISTS');
  const attempt=await api('diagnose',{failedInstallId:id,trust:true,fingerprint:fp,envelope});
  assert.equal(attempt.status,200);
  const diagId=(await attempt.json()).id;
  const diag=await DB.prepare('SELECT spec_json FROM v2_runner_jobs WHERE id=?').bind(diagId).first();
  assert.equal(JSON.parse(diag.spec_json).username,'ubuntu');
  assert.equal(JSON.parse(diag.spec_json).diagnostic,true);
  const clear={failedInstallId:id,diagnosticId:diagId};
  assert.equal((await api('clear-failed',clear)).status,409);
  await DB.prepare("UPDATE v2_runner_jobs SET state='ready',safe_code='DIAG_EXISTING_VPN',encrypted_credentials=NULL WHERE id=?")
    .bind(diagId).run();
  assert.equal((await api('clear-failed',clear)).status,409);
  await DB.prepare("UPDATE v2_runner_jobs SET safe_code='DIAG_PRECHECK_OK' WHERE id=?")
    .bind(diagId).run();
  assert.equal((await api('clear-failed',clear,other)).status,409);
  const clean=await api('clear-failed',clear);
  assert.equal(clean.status,200);
  assert.equal((await clean.json()).status,'CLEARED');
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM nodes').first()).n,0);
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM node_bootstrap_jobs').first()).n,0);
  assert.equal((await (await api('recent')).json()).failedInstall,null);
  const retried=await api('install',{probeId,trust:true,fingerprint:fp,envelope});
  assert.equal(retried.status,200);
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM nodes').first()).n,1);
  DB.close();
});

test('failed node cleanup refuses to delete when a route exists, even with a clean preflight',async()=>{
  const DB=database(),now=1000000,secret='s'.repeat(48);
  const env={DB,BOT_TOKEN:'test-token',ADMIN_TELEGRAM_IDS:'123',
    RUNNER_ENROLLMENT_ENABLED:'true',V2_EXECUTOR_BACKEND:'github-actions',RUNNER_SERVICE_SECRET:secret};
  const owner=await initData('test-token',123,1000);
  const node='test-protect01',ip='8.8.8.8',fp='SHA256:'+'a'.repeat(43);
  const failed=crypto.randomUUID(),diag=crypto.randomUUID();
  const spec={nodeId:node,provider:'aws',region:'test',ip,port:22,username:'ubuntu',userLimit:10,capacityGb:50,mode:'fresh'};
  await DB.prepare("INSERT INTO nodes(id,provider,region,lifecycle,user_limit,byte_limit) VALUES(?,'aws','test','enrolling',10,53687091200)").bind(node).run();
  await DB.prepare("INSERT INTO node_bootstrap_jobs(id,node_id,ip,owner_id,mode,state,created_ms,updated_ms) VALUES(?,?,?,'123','fresh','failed',?,?)")
    .bind(failed,node,ip,now-1000,now-500).run();
  await DB.prepare("INSERT INTO v2_runner_jobs(id,owner_id,kind,spec_json,fingerprint,state,created_ms,expires_ms) VALUES(?,'123','v2-install',?,?,'failed',?,?)")
    .bind(failed,JSON.stringify(spec),fp,now-1000,now+600000).run();
  await DB.prepare("INSERT INTO v2_runner_jobs(id,owner_id,kind,spec_json,fingerprint,state,safe_code,created_ms,expires_ms) VALUES(?,'123','v2-install',?,?,'ready','DIAG_PRECHECK_OK',?,?)")
    .bind(diag,JSON.stringify({...spec,diagnostic:true}),fp,now-100,now+600000).run();
  await DB.prepare("INSERT INTO routes(id,node_id,transport,listen_port,state) VALUES('route-protect',?,'reality',8443,'draft')")
    .bind(node).run();
  const response=await enrollmentApi(new Request('https://v2/api/enrollment/clear-failed',{
    method:'POST',headers:{'x-telegram-init-data':owner,'content-type':'application/json'},
    body:JSON.stringify({failedInstallId:failed,diagnosticId:diag})
  }),env,now);
  assert.equal(response.status,409);
  assert.equal((await response.json()).error,'NODE_RESET_UNSAFE');
  assert.ok(await DB.prepare('SELECT id FROM nodes WHERE id=?').bind(node).first());
  assert.ok(await DB.prepare('SELECT id FROM node_bootstrap_jobs WHERE id=?').bind(failed).first());
  DB.close();
});

test('enrollment page does not forget selected SSH key when the install enqueue is rejected',async()=>{
  const page=await worker.fetch(new Request('https://v2/enroll'),{},{});
  const html=await page.text();
  assert.match(html,/NODE_ALREADY_EXISTS:'این شناسه از نصب ناموفق قبلی/);
  assert.match(html,/probeExpires=job.expires_ms/);
  assert.match(html,/Date.now\(\)>=probeExpires/);
  assert.match(html,/el\('clearFailed'\)/);
  const failedMessage=html.indexOf('نصب آغاز نشد: ');
  const selectedFileClear=html.indexOf("el('keyfile').value='';",html.indexOf("el('form').onsubmit"));
  assert.ok(failedMessage>0&&selectedFileClear>0&&selectedFileClear<failedMessage);
  const catchMessage=html.slice(failedMessage,failedMessage+240);
  assert.doesNotMatch(catchMessage,/el\('keyfile'\).value=''/);
});

test('installed-node diagnosis needs a matching owned probe and leaves the node installed',async()=>{
  const DB=database(),now=1000000;
  const env={DB,BOT_TOKEN:'test-token',ADMIN_TELEGRAM_IDS:'123,456',
    RUNNER_ENROLLMENT_ENABLED:'true',V2_EXECUTOR_BACKEND:'github-actions',
    RUNNER_SERVICE_SECRET:'s'.repeat(48),GITHUB_ACTIONS_DISPATCH_TOKEN:'g'.repeat(48),
    RUNNER_PUBLIC_KEY:JSON.stringify({kid:'madar-v2-github-actions',kty:'RSA',alg:'RSA-OAEP-256',e:'AQAB',n:'A'.repeat(512)})};
  const owner=await initData(env.BOT_TOKEN,123,1000),other=await initData(env.BOT_TOKEN,456,1000);
  const id=crypto.randomUUID(),probeId=crypto.randomUUID(),fp='SHA256:'+'a'.repeat(43);
  const spec={nodeId:'Amazon-hanie',ip:'8.8.8.8',port:22,username:'ubuntu',mode:'fresh'};
  await DB.prepare("INSERT INTO nodes(id,provider,region,lifecycle,user_limit,byte_limit) VALUES('Amazon-hanie','aws','eu','ready',20,500)").run();
  await DB.prepare("INSERT INTO node_bootstrap_jobs(id,node_id,ip,owner_id,mode,state,created_ms,updated_ms) VALUES(?,'Amazon-hanie','8.8.8.8','123','fresh','installed',?,?)").bind(id,now,now).run();
  for(const [jobId,kind] of [[id,'v2-install'],[probeId,'probe']])
    await DB.prepare("INSERT INTO v2_runner_jobs(id,owner_id,kind,spec_json,fingerprint,state,created_ms,expires_ms) VALUES(?,'123',?,?,?,'ready',?,?)")
      .bind(jobId,kind,JSON.stringify(spec),fp,now,now+600000).run();
  const body={probeId,trust:true,fingerprint:fp,envelope:{v:1,key:'A'.repeat(512),iv:'A'.repeat(16),data:'A'.repeat(64)}};
  const start=(auth,data)=>enrollmentApi(new Request('https://v2/api/enrollment/diagnose-installed',{
    method:'POST',headers:{'x-telegram-init-data':auth,'content-type':'application/json'},body:JSON.stringify(data),
  }),env,now,async()=>true);
  assert.equal((await start(other,body)).status,409);
  assert.equal((await start(owner,{...body,fingerprint:'SHA256:'+'b'.repeat(43)})).status,409);
  const response=await start(owner,body);
  assert.equal(response.status,200);
  const jobId=(await response.json()).id;
  const run=(action,data)=>runnerApi(new Request('https://v2/api/runner/'+action,{
    method:'POST',headers:{authorization:'Bearer '+env.RUNNER_SERVICE_SECRET,'content-type':'application/json'},body:JSON.stringify(data),
  }),env,now);
  const leased=JSON.parse((await (await run('lease',{runnerId:'v2-github-actions',jobId})).json()).payload);
  assert.equal(leased.runtimeDiagnostic,true);
  assert.equal((await run('report',{id:jobId,leaseId:leased.leaseId,state:'ready',safeCode:'DIAG_RUNTIME_GENERATION'})).status,200);
  assert.equal((await DB.prepare('SELECT encrypted_credentials FROM v2_runner_jobs WHERE id=?').bind(jobId).first()).encrypted_credentials,null);
  assert.equal((await DB.prepare('SELECT state FROM node_bootstrap_jobs WHERE id=?').bind(id).first()).state,'installed');
  DB.close();
});

import {nodeUiRef,nodeDetails} from '../src/node-admin.mjs';
test('inspection uses owned installation instead of recent form data and never returns secrets',async()=>{
  const DB=database(),now=1000000;
  const env={DB,BOT_TOKEN:'test-token',ADMIN_TELEGRAM_IDS:'123,456',
    RUNNER_ENROLLMENT_ENABLED:'true',NODE_ENROLLMENT_PUBLIC_ORIGIN:'https://test.example'};
  const id=crypto.randomUUID(),ref=await nodeUiRef('test-node');
  const spec={nodeId:'test-node',provider:'aws',region:'eu',userLimit:20,capacityGb:500,
    ip:'8.8.8.8',port:22,username:'ubuntu',mode:'fresh'};
  await DB.prepare("INSERT INTO nodes(id,provider,region,lifecycle,user_limit,byte_limit) VALUES('test-node','aws','eu','ready',20,500)").run();
  await DB.prepare("INSERT INTO node_bootstrap_jobs(id,node_id,ip,owner_id,mode,state,created_ms,updated_ms) VALUES(?,'test-node','8.8.8.8','123','fresh','installed',?,?)").bind(id,now,now).run();
  await DB.prepare("INSERT INTO v2_runner_jobs(id,owner_id,kind,spec_json,fingerprint,state,created_ms,expires_ms) VALUES(?,'123','v2-install',?,?,'ready',?,?)")
    .bind(id,JSON.stringify({...spec,privateData:'hidden'}),'SHA256:'+'x'.repeat(43),now,now+600000).run();
  const button=async actor=>(await nodeDetails(DB,ref,actor,env)).replyMarkup.inline_keyboard.flat().find(b=>b.web_app);
  assert.equal((await button('123')).web_app.url,'https://test.example/enroll?inspect='+ref);
  assert.equal(await button('456'),undefined);
  const get=async user=>enrollmentApi(new Request('https://test.example/api/enrollment/inspect?ref='+ref,
    {headers:{'x-telegram-init-data':await initData(env.BOT_TOKEN,user,1000)}}),env,now);
  assert.equal((await get(456)).status,404);
  assert.deepEqual(await (await get(123)).json(),{spec});
  await DB.prepare("UPDATE node_bootstrap_jobs SET ip='8.8.4.4'").run();
  assert.equal((await get(123)).status,404);
});
