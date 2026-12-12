import test from 'node:test';
import assert from 'node:assert/strict';
import {reserveApprovedOrder,reconcileApprovedOrders} from '../src/provisioning.mjs';
import {DatabaseSync} from 'node:sqlite';
import {readdirSync,readFileSync} from 'node:fs';
import {availableForSale,resolveBotAction} from '../src/shop.mjs';
import {nodeRoute,deriveNodeKey,signNodeRequest} from '../src/node-control.mjs';
import {getCarrierFeed} from '../src/carrier-subscription.mjs';

const NOW=1800000000000;
const GB=1073741824;
function fixture(beforeOrder=()=>{}) {
  const raw=new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys=ON');
  for(const file of readdirSync(new URL('../migrations/',import.meta.url)).sort())
    raw.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
  const id='ready-node01',route=id+'_reality';
  raw.prepare('INSERT INTO nodes(id,provider,region,lifecycle,user_limit,byte_limit,desired_revision,acked_revision) VALUES(?,?,?,?,?,?,?,?)')
    .run(id,'AWS','eu','ready',3,5*GB,1,1);
  raw.exec("UPDATE nodes SET retail_enabled=1");
  raw.prepare('INSERT INTO routes(id,node_id,transport,state,verified_ms) VALUES(?,?,?,?,?)')
    .run(route,id,'reality','ready',NOW-1000);
  for(const [operator,port] of [['mci',443],['irancell',8443]])
    raw.prepare('INSERT INTO route_carrier_variants(route_id,operator,host,port,server_name,reality_public_key,reality_short_id,published,verified_ms) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(route,operator,'198.51.100.10',port,'www.cloudflare.com','A'.repeat(43),'abcd',1,NOW-1000);
  raw.prepare("INSERT INTO node_acks(node_id,revision,digest,status,observed_ms) VALUES(?,1,?,'accepted',?)")
    .run(id,'a'.repeat(64),NOW-1000);
  raw.prepare("INSERT INTO node_health(node_id,revision,observed_ms,xray_healthy,stats_healthy) VALUES(?,1,?,1,1)")
    .run(id,NOW-1000);
  const DB={async batch(statements){
    raw.exec('BEGIN');
    try{
      const result=[];
      for(const statement of statements)result.push(await statement.run());
      raw.exec('COMMIT');
      return result;
    }catch(error){raw.exec('ROLLBACK');throw error;}
  },prepare(sql){
    return {bind(...args){return {
      run:async()=>{
        if(sql.startsWith('INSERT INTO orders'))beforeOrder(raw);
        return {meta:{changes:raw.prepare(sql).run(...args).changes}};
      },
      first:async()=>raw.prepare(sql).get(...args)??null,
      all:async()=>({results:raw.prepare(sql).all(...args)}),
    };}};
  }};
  const check=()=>availableForSale(DB,{quota_bytes:GB},NOW);
  return {DB,raw,id,route,check};
}
test('retail offers capacity only after two current carrier routes, signed ACK and stats health',async()=>{
  const {raw,check}=fixture();
  try{assert.equal(await check(),true);}
  finally{raw.close();}
});
test('missing IranCell publication fails closed despite ready node and 443 listener',async()=>{
  const {raw,route,check}=fixture();
  try{
    raw.prepare("UPDATE route_carrier_variants SET published=0 WHERE route_id=? AND operator='irancell'").run(route);
    assert.equal(await check(),false);
  }finally{raw.close();}
});
test('stale signed health fails closed even when routes are published',async()=>{
  const {raw,id,check}=fixture();
  try{
    raw.prepare('UPDATE node_health SET observed_ms=? WHERE node_id=?').run(NOW-600001,id);
    assert.equal(await check(),false);
  }finally{raw.close();}
});
test('negative stats health fails closed',async()=>{
  const {raw,id,check}=fixture();
  try{
    raw.prepare('UPDATE node_health SET stats_healthy=0 WHERE node_id=?').run(id);
    assert.equal(await check(),false);
  }finally{raw.close();}
});
test('outdated signed node acceptance fails closed',async()=>{
  const {raw,id,check}=fixture();
  try{
    raw.prepare('UPDATE node_acks SET observed_ms=? WHERE node_id=?').run(NOW-600001,id);
    assert.equal(await check(),false);
  }finally{raw.close();}
});
test('node revision mismatch and quarantine fail closed',async()=>{
  const {raw,id,check}=fixture();
  try{
    raw.prepare('UPDATE nodes SET desired_revision=2 WHERE id=?').run(id);
    assert.equal(await check(),false);
    raw.prepare("UPDATE nodes SET desired_revision=1,lifecycle='quarantined' WHERE id=?").run(id);
    assert.equal(await check(),false);
  }finally{raw.close();}
});
test('capacity never oversells allocated bytes and user slots',async()=>{
  const {raw,id,check}=fixture();
  try{
    assert.equal(await availableForSale({prepare(sql) {
      return {bind(...args){return {first:async()=>raw.prepare(sql).get(...args)??null};}};
    }},{quota_bytes:6*GB},NOW),false);
    raw.prepare("UPDATE nodes SET user_limit=0 WHERE id=?").run(id);
    assert.equal(await check(),false);
  }finally{raw.close();}
});

for(const [scenario,change,expected] of [
  ['available',()=>{},1],
  ['withdrawn plan',raw=>raw.exec('UPDATE plans SET active=0'),0],
  ['changed price',raw=>raw.exec('UPDATE plans SET price_amount=150'),0],
  ['lost capacity',raw=>raw.exec('UPDATE nodes SET user_limit=0'),0],
]){
  test('checkout at insertion with '+scenario,async()=>{
    const {DB,raw}=fixture(change);
    try{
      raw.prepare("INSERT INTO plans(id,title_fa,title_en,price_amount,price_currency,quota_bytes,duration_days,active) VALUES('monthly','ماهانه','Monthly',100,'IRT',?,30,1)").run(GB);
      const payment='Payment destination for fixture only';
      const env={DB,ADMIN_TELEGRAM_IDS:'100',SHOP_ENABLED:'true',PROVISIONING_ENABLED:'true',
        SUBSCRIPTION_LINKS_ENABLED:'true',SUBSCRIPTION_API_ENABLED:'true',PAYMENT_INSTRUCTIONS:payment};
      const reply=await resolveBotAction(env,{actorId:'100',key:'buy:monthly',updateId:123},NOW);
      assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM orders').get().n,expected);
      assert.equal(reply.text.includes(payment),expected===1);
    }finally{raw.close();}
  });
}

test('test nodes remain excluded even with fresh evidence',async()=>{
  const {raw,check}=fixture();
  try{raw.exec('UPDATE nodes SET retail_enabled=0');assert.equal(await check(),false);}
  finally{raw.close();}
});
test('only one buyer gets payment details for the final slot; cancellation releases it',async()=>{
  const {DB,raw}=fixture();
  try{
    raw.exec("UPDATE nodes SET user_limit=1");
    raw.prepare("INSERT INTO plans(id,title_fa,title_en,price_amount,price_currency,quota_bytes,duration_days,active) VALUES('monthly','ماهانه','Monthly',100,'IRT',?,30,1)").run(GB);
    const payment='Payment destination for fixture only';
    const env={DB,ADMIN_TELEGRAM_IDS:'100,101',SHOP_ENABLED:'true',PROVISIONING_ENABLED:'true',
      SUBSCRIPTION_LINKS_ENABLED:'true',SUBSCRIPTION_API_ENABLED:'true',PAYMENT_INSTRUCTIONS:payment};
    const buy=(actorId,updateId)=>resolveBotAction(env,{actorId,key:'buy:monthly',updateId},NOW);
    const replies=await Promise.all([buy('100',123),buy('101',124)]);
    assert.equal(replies.filter(r=>r.text.includes(payment)).length,1);
    const hold=raw.prepare('SELECT customer_telegram_id,held_node,quoted_bytes,quoted_days,pay_until_ms FROM orders').get();
    assert.equal(hold.held_node,'ready-node01');
    assert.equal(hold.quoted_bytes,GB);
    assert.equal(hold.quoted_days,30);
    assert.equal(hold.pay_until_ms,NOW+1800000);
    raw.exec("UPDATE orders SET state='cancelled'");
    assert.ok((await buy(hold.customer_telegram_id==='100'?'101':'100',125)).text.includes(payment));
    raw.exec("UPDATE orders SET state='receipt_submitted' WHERE state='pending'");
    raw.exec("UPDATE orders SET state='approved' WHERE state='receipt_submitted'");
    raw.exec("UPDATE plans SET quota_bytes=1,duration_days=1");
    const order=raw.prepare("SELECT id FROM orders WHERE state='approved'").get();
    const credentialKey=btoa('k'.repeat(32)).replace(/=+$/,'');
    const reserved=await reserveApprovedOrder({...env,SUBSCRIPTION_CREDENTIAL_KEY:credentialKey},order.id,NOW);
    assert.equal(reserved.status,'reserved');
    assert.equal(raw.prepare('SELECT SUM(quota_bytes) AS n FROM retail_capacity_usage').get().n,GB);
    assert.equal(raw.prepare('SELECT max_bytes FROM subscriptions WHERE order_id=?').get(order.id).max_bytes,GB);
  }finally{raw.close();}
});

function retailCheckoutFixture() {
  const {DB,raw}=fixture();
  const customer='100001', admin='100002', payment='TEST ONLY: no money or bank account';
  raw.prepare("INSERT INTO plans(id,title_fa,title_en,price_amount,price_currency,quota_bytes,duration_days,active) VALUES('monthly','ماهانه','Monthly',100,'IRT',?,30,1)").run(GB);
  raw.prepare("INSERT INTO customers(telegram_id,locale) VALUES(?,'fa')").run(customer);
  raw.prepare("INSERT INTO telegram_bot_activations(telegram_id,channel_id,activated_ms,last_verified_ms) VALUES(?,?,?,?)")
    .run(customer,'@fixture',NOW,NOW);
  const env={DB,ADMIN_TELEGRAM_IDS:admin,SHOP_ENABLED:'true',PROVISIONING_ENABLED:'true',
    SUBSCRIPTION_LINKS_ENABLED:'true',SUBSCRIPTION_API_ENABLED:'true',PAYMENT_INSTRUCTIONS:payment,
    SUBSCRIPTION_CREDENTIAL_KEY:btoa('k'.repeat(32)).replace(/=+$/,'')};
  let updateId=1000;
  const customerAction=(key,at=NOW,extra={})=>resolveBotAction(env,{actorId:customer,chatId:customer,key,locale:'fa',updateId:++updateId,...extra},at);
  const adminAction=(key)=>resolveBotAction(env,{actorId:admin,chatId:admin,key,locale:'fa',updateId:++updateId},NOW);
  return {raw,customerAction,adminAction,env,payment};
}

test('expired unpaid checkout tells the customer not to pay before the cleanup job runs',async()=>{
  const {raw,customerAction,payment}=retailCheckoutFixture();
  try{
    assert.match((await customerAction('buy:monthly')).text,new RegExp(payment));
    const {id}=raw.prepare('SELECT id FROM orders').get();
    const details=await customerAction('orders:view:'+id,NOW+1800000);
    assert.match(details.text,/مهلت پرداخت.*گذشته/);
    assert.match(details.text,/پرداخت نکنید/);
    assert.ok(!details.text.includes(payment));
  }finally{raw.close();}
});

test('retrying checkout after its own hold expires does not require the cleanup job',async()=>{
  const {raw,customerAction,payment}=retailCheckoutFixture();
  try{
    raw.exec('UPDATE nodes SET user_limit=1');
    assert.match((await customerAction('buy:monthly')).text,new RegExp(payment));
    const later=NOW+1800000;
    raw.prepare("UPDATE node_health SET observed_ms=?").run(later);
    raw.prepare("UPDATE node_acks SET observed_ms=?").run(later);
    raw.prepare("UPDATE routes SET verified_ms=?").run(later);
    raw.prepare("UPDATE route_carrier_variants SET verified_ms=?").run(later);
    const response=await customerAction('buy:monthly',later);
    assert.match(response.text,new RegExp(payment));
    assert.deepEqual(raw.prepare("SELECT state FROM orders ORDER BY pay_until_ms").all().map(row=>row.state),['cancelled','pending']);
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM retail_capacity_usage").get().n,1);
  }finally{raw.close();}
});

test('storefront sends one receipt, requires manager approval, then reserves a subscription but does not activate it early',async()=>{
  const {raw,customerAction,adminAction,env}=retailCheckoutFixture();
  try{
    await customerAction('buy:monthly');
    const order=raw.prepare('SELECT id FROM orders').get();
    assert.match((await customerAction('photo',NOW,{photoId:'fake_receipt_image'})).text,/رسید ثبت شد/);
    await customerAction('photo',NOW,{photoId:'fake_receipt_retry'});
    assert.equal(raw.prepare('SELECT count(*) n FROM receipts').get().n,1);
    assert.equal(raw.prepare('SELECT count(*) n FROM telegram_notifications').get().n,1);
    assert.equal((await adminAction('admin:receipt:'+order.id)).photoId,'fake_receipt_image');
    assert.match((await customerAction('approve:'+order.id)).text,/دسترسی/);
    await adminAction('admin:review:approve:'+order.id);
    assert.equal(raw.prepare('SELECT state FROM orders').get().state,'receipt_submitted');
    await adminAction('approve:'+order.id);
    await adminAction('approve:'+order.id);
    assert.equal(raw.prepare('SELECT state FROM receipts').get().state,'accepted');
    assert.equal(raw.prepare('SELECT state FROM orders').get().state,'approved');
    assert.equal(raw.prepare('SELECT count(*) n FROM subscriptions').get().n,0);
    assert.equal((await reserveApprovedOrder(env,order.id,NOW)).status,'reserved');
    assert.equal(raw.prepare('SELECT state FROM subscriptions').get().state,'pending');
  }finally{raw.close();}
});

async function renewalFixture(){
  const f=retailCheckoutFixture(), {raw,customerAction,adminAction,env}=f;
  env.NODE_MASTER_KEY=btoa('n'.repeat(32)).replace(/=+$/,'');
  env.SUBSCRIPTION_PUBLIC_ORIGIN='https://madar.example';
  const node='ready-node01', key=await deriveNodeKey(env.NODE_MASTER_KEY,node);
  async function nodeCall(path,payload,at=NOW){
    const method=payload?'POST':'GET',body=payload?JSON.stringify(payload):'';
    const nonce=crypto.randomUUID().replace(/-/g,''),stamp=Math.floor(at/1000);
    const signature=await signNodeRequest(key,method,path,stamp,nonce,new TextEncoder().encode(body));
    return nodeRoute(new Request('https://madar.example'+path,{method,headers:{
      'x-madar-node-id':node,'x-madar-node-timestamp':String(stamp),
      'x-madar-node-nonce':nonce,'x-madar-node-signature':signature,
    },...(payload?{body}:{})}),env,at);
  }
  async function approve(id){
    await customerAction('photo',NOW,{photoId:'fake_receipt_image'});
    await adminAction('approve:'+id);
  }
  await customerAction('buy:monthly');
  const first=raw.prepare('SELECT id FROM orders').get().id;
  await approve(first);
  const {subscriptionId}=await reserveApprovedOrder(env,first,NOW);
  const manifest=async(at=NOW)=>(await (await nodeCall('/api/node/v1/clients',null,at)).json()).payload.clients[0];
  const ack=async(terms={},at=NOW)=>{
    const uuid=(await manifest(at)).uuid;
    const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(uuid))),x=>x.toString(16).padStart(2,'0')).join('');
    return nodeCall('/api/node/v1/clients/ack',{revision:1,ports:[443,8443],xray_healthy:true,
      clients:[{subscription_id:subscriptionId,uuid_sha256:hash,...terms}]},at);
  };
  assert.equal((await ack()).status,200);
  raw.prepare('UPDATE subscriptions SET used_bytes=?').run(GB/2);
  raw.exec('UPDATE nodes SET user_limit=1');
  const original=await manifest();
  const url=(await customerAction('my:link:'+subscriptionId)).text.match(/https:\/\/madar\.example\/s\/[A-Za-z0-9_-]+/)[0];
  const encoded=btoa(String.fromCharCode(...subscriptionId.replace(/-/g,'').match(/../g).map(x=>parseInt(x,16))))
    .replace(/=+$/,'').replace(/\+/g,'-').replace(/\//g,'_');
  return {...f,approve,first,subscriptionId,original,url,ack,manifest,renewKey:'renew:'+encoded+':monthly'};
}

test('retail renewal adds frozen bytes/days at a full node, preserves the original link and waits for exact node terms',async()=>{
  const {raw,env,customerAction,payment,approve,first,original,url,ack,manifest,renewKey,subscriptionId}=await renewalFixture();
  try{
    assert.equal((await getCarrierFeed(new Request(url),env,NOW)).status,200);
    assert.ok(!(await customerAction(renewKey)).text.includes(payment));
    env.RENEWAL_ENABLED='true';
    assert.ok(!(await customerAction(renewKey)).text.includes(payment),'legacy UUID-only ACK must not sell renewal');
    assert.equal((await ack({quota_bytes:original.quota_bytes,expires_at:original.expires_at})).status,200);
    assert.ok((await customerAction('my')).replyMarkup.inline_keyboard.flat().some(b=>b.callback_data==='v2:renew:'+subscriptionId));
    assert.ok((await customerAction(renewKey)).text.includes(payment));
    const {id}=raw.prepare('SELECT id FROM orders WHERE id<>?').get(first);
    await approve(id);
    raw.exec('UPDATE plans SET quota_bytes=1,duration_days=1');
    assert.equal((await reserveApprovedOrder(env,id,NOW)).status,'renewal_pending_node');
    assert.equal((await reserveApprovedOrder(env,id,NOW)).status,'not_approved');
    const renewed=await manifest();
    assert.equal(renewed.subscription_id,subscriptionId);
    assert.equal(renewed.uuid,original.uuid);
    assert.equal(renewed.used_bytes,GB/2);
    assert.equal(renewed.quota_bytes,2*GB);
    assert.equal(renewed.expires_at,original.expires_at+30*86400000);
    assert.equal(raw.prepare('SELECT count(*) n FROM node_allocations').get().n,1);
    assert.equal(raw.prepare('SELECT expires_at FROM subscription_tokens').get().expires_at,renewed.expires_at);
    assert.equal((await ack()).status,200);
    await ack({quota_bytes:renewed.quota_bytes,expires_at:original.expires_at});
    assert.equal(raw.prepare('SELECT state FROM orders WHERE id=?').get(id).state,'provisioning');
    for(let i=0;i<2;i++)
      await ack({quota_bytes:renewed.quota_bytes,expires_at:renewed.expires_at});
    assert.equal(raw.prepare('SELECT state FROM orders WHERE id=?').get(id).state,'fulfilled');
    assert.equal(raw.prepare("SELECT count(*) n FROM telegram_notifications WHERE id=?").get('renewal-active:'+id).n,1);
    const after=original.expires_at+1000;
    for(const table of ['routes','route_carrier_variants'])raw.prepare('UPDATE '+table+' SET verified_ms=?').run(after);
    await ack({quota_bytes:renewed.quota_bytes,expires_at:renewed.expires_at},after);
    const feed=await getCarrierFeed(new Request(url),env,after);
    assert.equal(feed.status,200);
    assert.equal(atob(await feed.text()).trim().split('\n').length,2);
  }finally{raw.close();}
});

test('renewal checkout fails closed for nonowner, no extra bytes and revoked subscription',async()=>{
  const {raw,env,customerAction,approve,original,ack,renewKey,payment,first}=await renewalFixture();
  try{
    env.RENEWAL_ENABLED='true';
    await ack({quota_bytes:original.quota_bytes,expires_at:original.expires_at});
    // A different actor has passed normal bot activation but does not own the subscription.
    const actor='100003';
    raw.prepare("INSERT INTO customers(telegram_id) VALUES(?)").run(actor);
    raw.prepare("INSERT INTO telegram_bot_activations(telegram_id,channel_id,activated_ms,last_verified_ms) VALUES(?,?,?,?)")
      .run(actor,'@fixture',NOW,NOW);
    assert.ok(!(await customerAction(renewKey,NOW,{actorId:actor,chatId:actor})).text.includes(payment));
    raw.prepare('UPDATE nodes SET byte_limit=?').run(2*GB-1);
    assert.ok(!(await customerAction(renewKey)).text.includes(payment));
    raw.prepare('UPDATE nodes SET byte_limit=?').run(2*GB);
    assert.ok((await customerAction(renewKey)).text.includes(payment));
    const {id}=raw.prepare('SELECT id FROM orders WHERE id<>?').get(first);
    await approve(id);
    raw.exec("UPDATE subscriptions SET state='revoked'");
    for(let i=0;i<2;i++)
      assert.equal((await reconcileApprovedOrders(env,NOW))[0].status,'renewal_review');
    assert.equal(raw.prepare('SELECT state FROM orders WHERE id=?').get(id).state,'approved');
    assert.equal(raw.prepare('SELECT max_bytes FROM subscriptions').get().max_bytes,GB);
    assert.equal(raw.prepare("SELECT count(*) n FROM telegram_notifications WHERE id LIKE 'renewal-review:%'").get().n,1);
  }finally{raw.close();}
});

test('renewal pay window will not start if original expiry precedes it; no application without accepted receipt',async()=>{
  const {raw,env,customerAction,original,ack,renewKey,payment,first}=await renewalFixture();
  try{
    env.RENEWAL_ENABLED='true';
    await ack({quota_bytes:original.quota_bytes,expires_at:original.expires_at});
    raw.prepare('UPDATE subscriptions SET expires_at=?').run(NOW+1800000);
    assert.ok(!(await customerAction(renewKey)).text.includes(payment));
    raw.prepare('UPDATE subscriptions SET expires_at=?').run(original.expires_at);
    assert.ok((await customerAction(renewKey)).text.includes(payment));
    const {id}=raw.prepare('SELECT id FROM orders WHERE id<>?').get(first);
    raw.prepare("UPDATE orders SET state='receipt_submitted' WHERE id=?").run(id);
    raw.prepare("UPDATE orders SET state='approved' WHERE id=?").run(id);
    assert.equal((await reserveApprovedOrder(env,id,NOW)).status,'renewal_review');
    assert.equal(raw.prepare('SELECT expires_at FROM subscriptions').get().expires_at,original.expires_at);
  }finally{raw.close();}
});

test('renewal deadline passed after payment needs review and cannot reanimate expired entitlement',async()=>{
  const {raw,env,customerAction,approve,original,ack,renewKey,payment,first}=await renewalFixture();
  try{
    env.RENEWAL_ENABLED='true';
    await ack({quota_bytes:original.quota_bytes,expires_at:original.expires_at});
    assert.ok((await customerAction(renewKey)).text.includes(payment));
    const {id}=raw.prepare('SELECT id FROM orders WHERE id<>?').get(first);
    await approve(id);
    raw.prepare('UPDATE subscriptions SET expires_at=?').run(NOW);
    assert.equal((await reserveApprovedOrder(env,id,NOW)).status,'renewal_review');
    assert.equal(raw.prepare('SELECT max_bytes FROM subscriptions').get().max_bytes,GB);
    assert.equal(raw.prepare('SELECT state FROM orders WHERE id=?').get(id).state,'approved');
  }finally{raw.close();}
});
