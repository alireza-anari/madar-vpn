function healthyNodeSql(sameSlot=false,extra="") {
  const slotCheck=sameSlot?">=":">";
  return "SELECT n.id FROM nodes n " +
    "JOIN routes r ON r.node_id=n.id AND r.id=n.id||'_reality' " +
    "JOIN route_carrier_variants m ON m.route_id=r.id AND m.operator='mci' " +
      "AND m.port=443 AND m.published=1 AND m.verified_ms BETWEEN ? AND ? " +
    "JOIN route_carrier_variants i ON i.route_id=r.id AND i.operator='irancell' " +
      "AND i.port=8443 AND i.published=1 AND i.verified_ms BETWEEN ? AND ? " +
    "WHERE n.retail_enabled=1 AND n.lifecycle='ready' AND n.desired_revision=n.acked_revision " +
    "AND r.transport='reality' AND r.state='ready' AND r.verified_ms BETWEEN ? AND ? " +
    "AND n.user_limit "+slotCheck+" (SELECT COALESCE(SUM(a.slots),0) FROM retail_capacity_usage a " +
      "WHERE a.node_id=n.id) " +
    "AND n.byte_limit - (SELECT COALESCE(SUM(a.quota_bytes),0) " +
      "FROM retail_capacity_usage a WHERE a.node_id=n.id " +
      ") >= ? " +
    "AND EXISTS(SELECT 1 FROM node_health h WHERE h.node_id=n.id " +
      "AND h.revision=n.desired_revision AND h.xray_healthy=1 AND h.stats_healthy=1 " +
      "AND h.observed_ms BETWEEN ? AND ?) " +
    "AND EXISTS(SELECT 1 FROM node_acks a WHERE a.node_id=n.id " +
      "AND a.revision=n.desired_revision AND a.status='accepted' " +
      "AND a.observed_ms BETWEEN ? AND ?)"+extra+" ORDER BY n.id LIMIT 1";
}

export const HEALTHY_NODE_SQL=healthyNodeSql();

export function capacityBindings(quota,nowMs) {
  const from=nowMs-600000;
  return [from,nowMs,from,nowMs,from,nowMs,quota,from,nowMs,from,nowMs];
}

// Renewals may reuse a full node's already occupied slot, but need extra bytes.
const RENEWAL_NODE_SQL=healthyNodeSql(true,
    " AND EXISTS(SELECT 1 FROM subscriptions s "+
    "JOIN customers c ON c.telegram_id=s.owner_telegram_id "+
    "JOIN orders prior ON prior.id=s.order_id "+
    "JOIN node_allocations a ON a.subscription_id=s.id "+
    "JOIN node_client_acks ack ON ack.node_id=a.node_id AND ack.subscription_id=s.id "+
    "WHERE s.id=? AND s.owner_telegram_id=? AND s.expires_at>? "+
    "AND s.state='active' AND s.max_bytes>s.used_bytes AND c.state='active' "+
    "AND prior.state='fulfilled' AND prior.quoted_amount>0 "+
    "AND prior.held_node=n.id AND prior.customer_telegram_id=s.owner_telegram_id "+
    "AND a.node_id=n.id AND a.state='active' AND a.quota_bytes=s.max_bytes "+
    "AND (SELECT COUNT(*) FROM node_allocations WHERE subscription_id=s.id AND state IN ('reserved','active'))=1 "+
    "AND ack.revision=n.desired_revision AND ack.terms_observed_ms BETWEEN ? AND ?)");

function renewalBindings(subId,actorId,quota,nowMs,minExpiry){
  return [...capacityBindings(quota,nowMs),subId,actorId,minExpiry,nowMs-600000,nowMs];
}

export async function renewalAvailable(db,subId,actorId,quota,nowMs){
  if(!Number.isSafeInteger(quota)||quota<0)return false;
  return !!await db.prepare(RENEWAL_NODE_SQL)
    .bind(...renewalBindings(subId,actorId,quota,nowMs,nowMs+1800000)).first();
}

export async function createRenewalOrder(db,id,e,p,subId,nowMs){
  return db.prepare(
    "INSERT INTO orders(id,customer_telegram_id,seller_telegram_id,plan_id,idempotency_key,quoted_amount,"+
    "quoted_currency,held_node,quoted_bytes,quoted_days,pay_until_ms,renew_subscription_id) "+
    "SELECT ?,?,(SELECT seller_telegram_id FROM customers WHERE telegram_id=?),plans.id,?,price_amount,price_currency,"+
    "candidate.id,quota_bytes,duration_days,?,? FROM plans CROSS JOIN ("+RENEWAL_NODE_SQL+") candidate "+
    "WHERE plans.id=? AND active=1 AND price_amount=? AND price_amount>0 AND price_currency=? AND quota_bytes=? AND duration_days=?"
  ).bind(id,e.actorId,e.actorId,'telegram-update:'+e.updateId,nowMs+1800000,subId,
    ...renewalBindings(subId,e.actorId,p.quota_bytes,nowMs,nowMs+1800000),
    p.id,p.price_amount,p.price_currency,p.quota_bytes,p.duration_days).run();
}

export async function applyApprovedRenewal(env,order,nowMs,targetNodeId){
  if(targetNodeId!==null&&targetNodeId!==order.held_node)return {status:'bad_target_node'};
  try{
    // Its quoted bytes are already counted in the hold, so the new demand here is zero.
    const result=await env.DB.prepare(
      "UPDATE orders SET state='provisioning',renew_applied_ms=?,updated_at=CURRENT_TIMESTAMP "+
      "WHERE id=? AND state='approved' AND held_node=(SELECT id FROM ("+RENEWAL_NODE_SQL+")) "+
      "AND EXISTS(SELECT 1 FROM receipts WHERE order_id=orders.id AND state='accepted')"
    ).bind(nowMs,order.id,...renewalBindings(order.renew_subscription_id,order.customer_telegram_id,0,nowMs,nowMs)).run();
    if(result.meta?.changes===1)return {status:'renewal_pending_node',subscriptionId:order.renew_subscription_id,nodeId:order.held_node};
  }catch{return {status:'renewal_review'};}
  return {status:'renewal_review'};
}

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function compactSubscriptionId(id){
  if(!UUID.test(id??''))return null;
  return btoa(String.fromCharCode(...id.replace(/-/g,'').match(/../g).map(x=>parseInt(x,16))))
    .replace(/=+$/,'').replace(/\+/g,'-').replace(/\//g,'_');
}
export function expandSubscriptionId(compact){
  if(!/^[A-Za-z0-9_-]{22}$/.test(compact??''))return null;
  const hex=Array.from(atob(compact.replace(/-/g,'+').replace(/_/g,'/')+'=='),
    x=>x.charCodeAt(0).toString(16).padStart(2,'0')).join('');
  const id=hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5');
  return compactSubscriptionId(id)===compact?id:null;
}
