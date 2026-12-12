import {nodeUiRef} from './node-admin.mjs';
/** V2 order reservation modeled on V1's durable account lifecycle.
 * No customer access is activated until a signed node client ACK reports
 * the exact UUID installed in Xray. Never uses V1 D1 or modifies Telegram UI.
 */
import {applyApprovedRenewal} from './renewals.mjs';
import {wrapClientUuid} from './subscription.mjs';
import {enabled as featureEnabled} from './feature-flags.mjs';

const validOrder=id=>typeof id==='string'&&id.length>0&&id.length<=80;
export async function reserveApprovedOrder(env,orderId,nowMs=Date.now(),targetNodeId=null) {
  if(!env.DB||!env.SUBSCRIPTION_CREDENTIAL_KEY||!validOrder(orderId))
    return {status:'not_configured'};
  if(targetNodeId!==null&&!/^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/.test(targetNodeId))
    return {status:'bad_target_node'};
  const db=env.DB;
  const order=await db.prepare(
    "SELECT o.id,o.customer_telegram_id,COALESCE(o.quoted_bytes,p.quota_bytes) AS quota_bytes,o.held_node,o.renew_subscription_id,o.idempotency_key,o.plan_id,o.quoted_amount,p.duration_days "+
    "FROM orders o JOIN plans p ON p.id=o.plan_id "+
    "JOIN customers c ON c.telegram_id=o.customer_telegram_id "+
    "WHERE o.id=? AND o.state='approved' AND c.state='active'"
  ).bind(orderId).first();
  if(!order)return {status:'not_approved'};
  const e2e=order.idempotency_key?.startsWith('admin-e2e:')??false;
  if(e2e){
    const ref=await nodeUiRef(targetNodeId);
    if(!ref||order.held_node||order.renew_subscription_id||order.plan_id!=='v2-admin-e2e-100mb-1day'||
       order.quoted_amount!==0||order.id!=='e2e-'+ref||order.idempotency_key!=='admin-e2e:'+ref||
       env.ADMIN_E2E_TEST_ENABLED!=='true')return {status:'bad_target_node'};
  }
  if(order.renew_subscription_id)return applyApprovedRenewal(env,order,nowMs,targetNodeId);
  const selectedNode=order.held_node??targetNodeId;
  // One node quota pool, two separate REALITY carrier endpoints. A route
  // must have current field evidence, current signed ACK and free capacity.
  const node=await db.prepare(
    "SELECT n.id FROM nodes n "+
    "JOIN routes r ON r.node_id=n.id AND r.id=n.id||'_reality' "+
    "JOIN route_carrier_variants m ON m.route_id=r.id AND m.operator='mci' "+
      "AND m.port=443 AND m.published=1 AND m.verified_ms BETWEEN ? AND ? "+
    "JOIN route_carrier_variants i ON i.route_id=r.id AND i.operator='irancell' "+
      "AND i.port=8443 AND i.published=1 AND i.verified_ms BETWEEN ? AND ? "+
    "WHERE n.lifecycle='ready' AND n.desired_revision=n.acked_revision "+
    "AND r.state='ready' AND r.verified_ms BETWEEN ? AND ? "+
    "AND n.user_limit>(SELECT COALESCE(SUM(a.slots),0) FROM retail_capacity_usage a "+
      "WHERE a.node_id=n.id AND a.order_id IS NOT ?) "+
    "AND n.byte_limit-(SELECT COALESCE(SUM(a.quota_bytes),0) "+
      "FROM retail_capacity_usage a WHERE a.node_id=n.id "+
      "AND a.order_id IS NOT ?)>=? "+
    "AND EXISTS(SELECT 1 FROM node_health h WHERE h.node_id=n.id "+
      "AND h.revision=n.desired_revision AND h.xray_healthy=1 AND h.stats_healthy=1 "+
      "AND h.observed_ms BETWEEN ? AND ?) "+
    (order.held_node?"AND n.retail_enabled=1 AND EXISTS(SELECT 1 FROM node_acks k WHERE k.node_id=n.id "+
      "AND k.revision=n.desired_revision AND k.status='accepted' AND k.observed_ms BETWEEN ? AND ?) ":"")+
    (e2e?"AND EXISTS(SELECT 1 FROM node_bootstrap_jobs j WHERE j.node_id=n.id AND j.state='installed' AND j.owner_id=?) ":"")+
    (selectedNode==null?"":"AND n.id=? ")+
    "ORDER BY n.id LIMIT 1"
  ).bind(nowMs-600000,nowMs,nowMs-600000,nowMs,
    nowMs-600000,nowMs,orderId,orderId,order.quota_bytes,nowMs-600000,nowMs,
    ...(order.held_node?[nowMs-600000,nowMs]:[]),...(e2e?[order.customer_telegram_id]:[]),...(selectedNode==null?[]:[selectedNode])).first();
  if(!node)return {status:'no_verified_capacity'};
  const subId=crypto.randomUUID(),allocationId=crypto.randomUUID(),uuid=crypto.randomUUID();
  const credential=await wrapClientUuid(uuid,env.SUBSCRIPTION_CREDENTIAL_KEY);
  try {
    const changes=await db.batch([
      db.prepare(
        "UPDATE orders SET state='provisioning',updated_at=CURRENT_TIMESTAMP "+
        "WHERE id=? AND state='approved'"
      ).bind(orderId),
      db.prepare(
        "INSERT INTO subscriptions(id,owner_telegram_id,state,expires_at,order_id,max_bytes,used_bytes) "+
        "SELECT ?,?,'pending',0,?,?,0 WHERE EXISTS("+
        "SELECT 1 FROM orders WHERE id=? AND state='provisioning')"
      ).bind(subId,order.customer_telegram_id,orderId,order.quota_bytes,orderId),
      db.prepare(
        "INSERT INTO subscription_credentials(subscription_id,ciphertext_b64,nonce_b64,key_version) "+
        "VALUES(?,?,?,1)"
      ).bind(subId,credential.ciphertext_b64,credential.nonce_b64),
      db.prepare(
        "INSERT INTO node_allocations(id,node_id,subscription_id,quota_bytes,state) "+
        "VALUES(?,?,?,?,'reserved')"
      ).bind(allocationId,node.id,subId,order.quota_bytes),
    ]);
    if(changes[0]?.meta?.changes!==1)return {status:'concurrent_change'};
  }catch{return {status:'reservation_rejected'};}
  return {status:'reserved',subscriptionId:subId,nodeId:node.id};
}

export async function reconcileApprovedOrders(env,nowMs=Date.now(),limit=3) {
  if(!featureEnabled(env,'PROVISIONING_ENABLED')||!env.DB||!env.SUBSCRIPTION_CREDENTIAL_KEY)
    return [];
  const pending=(await env.DB.prepare(
    "SELECT id FROM orders WHERE state='approved' AND renew_subscription_id IS NULL "+
    "AND substr(idempotency_key,1,10)<>'admin-e2e:' ORDER BY updated_at,id LIMIT ?"
  ).bind(Math.min(10,Math.max(1,limit))).all()).results??[];
  const outcomes=[];
  for(const order of pending)outcomes.push({
    id:order.id,...await reserveApprovedOrder(env,order.id,nowMs),
  });
  const renewals=(await env.DB.prepare(
    "SELECT id,customer_telegram_id,renew_subscription_id FROM orders WHERE state='approved' "+
    "AND renew_subscription_id IS NOT NULL ORDER BY updated_at,id LIMIT ?"
  ).bind(Math.min(10,Math.max(1,limit))).all()).results??[];
  const admins=[...new Set((env.ADMIN_TELEGRAM_IDS??'').split(',').map(x=>x.trim())
    .filter(x=>/^\d{1,20}$/.test(x)))].slice(0,20);
  async function notifyRenewalReview(order,state){
    if(!admins.length)return;
    const notices=admins.map(admin=>env.DB.prepare(
      "INSERT OR IGNORE INTO telegram_notifications(id,chat_id,body,due_ms) "+
      "SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM orders WHERE id=? AND state=?)"
    ).bind('renewal-review:'+order.id+':'+admin,admin,
      'تمدید سفارش '+order.id+' تأیید نهایی نشد. اعتبار اشتراک و سلامت سرور را بررسی کنید؛ وجه خودکار بازگردانده نشده است.',
      nowMs,order.id,state));
    await env.DB.batch(notices);
  }
  for(const order of renewals){
    const outcome=await reserveApprovedOrder(env,order.id,nowMs);
    outcomes.push({id:order.id,...outcome});
    if(outcome.status!=='renewal_review')continue;
    // Rotate blocked renewals; never refund automatically.
    await env.DB.prepare(
      "UPDATE orders SET updated_at=CURRENT_TIMESTAMP WHERE id=? AND state='approved'"
    ).bind(order.id).run();
    await notifyRenewalReview(order,'approved');
  }
  if(admins.length){
    const stuck=(await env.DB.prepare(
      "SELECT id FROM orders WHERE renew_subscription_id IS NOT NULL AND state='provisioning' "+
      "AND renew_applied_ms<=? AND NOT EXISTS(SELECT 1 FROM telegram_notifications t "+
      "WHERE t.id LIKE 'renewal-review:'||orders.id||':%') ORDER BY renew_applied_ms,id LIMIT ?"
    ).bind(nowMs-600000,Math.min(10,Math.max(1,limit))).all()).results??[];
    for(const order of stuck)await notifyRenewalReview(order,'provisioning');
  }
  return outcomes;
}
