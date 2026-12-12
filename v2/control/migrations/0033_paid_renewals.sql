-- V2 only. Renewal holds consume bytes but not additional client slots.
ALTER TABLE orders ADD COLUMN renew_subscription_id TEXT REFERENCES subscriptions(id);
ALTER TABLE orders ADD COLUMN renew_applied_ms INTEGER;
ALTER TABLE node_client_acks ADD COLUMN terms_observed_ms INTEGER;

CREATE INDEX v2_open_renewals ON orders(renew_subscription_id,state)
 WHERE renew_subscription_id IS NOT NULL;

DROP TRIGGER retail_allocation_insert;
DROP TRIGGER retail_allocation_update;
DROP VIEW retail_capacity_usage;

CREATE VIEW retail_capacity_usage AS
SELECT node_id,quota_bytes,id AS allocation_id,NULL AS order_id,1 AS slots FROM node_allocations
 WHERE state IN ('reserved','active')
UNION ALL
SELECT held_node,quoted_bytes,NULL,id,(renew_subscription_id IS NULL) FROM orders
 WHERE held_node IS NOT NULL AND state IN ('pending','receipt_submitted','approved');

CREATE TRIGGER retail_allocation_insert BEFORE INSERT ON node_allocations
WHEN NEW.state IN ('reserved','active') AND EXISTS(
 SELECT 1 FROM orders WHERE held_node=NEW.node_id AND state IN ('pending','receipt_submitted','approved')
)
BEGIN
 SELECT CASE WHEN COALESCE(SUM(u.slots),0)+1>n.user_limit
   OR COALESCE(SUM(u.quota_bytes),0)+NEW.quota_bytes>n.byte_limit
 THEN RAISE(ABORT,'NODE_RETAIL_CAPACITY_HELD') END
 FROM nodes n LEFT JOIN retail_capacity_usage u ON u.node_id=n.id WHERE n.id=NEW.node_id
 GROUP BY n.id;
END;

CREATE TRIGGER retail_allocation_update BEFORE UPDATE OF state,quota_bytes,node_id ON node_allocations
WHEN NEW.state IN ('reserved','active') AND EXISTS(
 SELECT 1 FROM orders WHERE held_node=NEW.node_id AND state IN ('pending','receipt_submitted','approved')
)
BEGIN
 SELECT CASE WHEN COALESCE(SUM(u.slots),0)+1>n.user_limit
   OR COALESCE(SUM(u.quota_bytes),0)+NEW.quota_bytes>n.byte_limit
 THEN RAISE(ABORT,'NODE_RETAIL_CAPACITY_HELD') END
 FROM nodes n LEFT JOIN retail_capacity_usage u ON u.node_id=n.id AND u.allocation_id IS NOT OLD.id
 WHERE n.id=NEW.node_id GROUP BY n.id;
END;

CREATE TRIGGER v2_assign_paid_renewal AFTER UPDATE OF state ON orders
WHEN OLD.state='approved' AND NEW.state='provisioning' AND NEW.renew_subscription_id IS NOT NULL
BEGIN
 SELECT CASE WHEN NEW.renew_applied_ms IS NULL OR NEW.quoted_bytes IS NULL OR NEW.quoted_days IS NULL
   OR NOT EXISTS(SELECT 1 FROM receipts WHERE order_id=NEW.id AND state='accepted'
                 AND upload_by_telegram_id=NEW.customer_telegram_id)
   OR NOT EXISTS(
     SELECT 1 FROM subscriptions s JOIN node_allocations a ON a.subscription_id=s.id
     JOIN orders prior ON prior.id=s.order_id JOIN customers c ON c.telegram_id=s.owner_telegram_id
     WHERE s.id=NEW.renew_subscription_id AND s.owner_telegram_id=NEW.customer_telegram_id
       AND s.state='active' AND s.expires_at>NEW.renew_applied_ms AND s.max_bytes>s.used_bytes
       AND s.max_bytes<=9007199254740991-NEW.quoted_bytes
       AND s.expires_at<=9007199254740991-NEW.quoted_days*86400000
       AND c.state='active' AND prior.state='fulfilled' AND prior.quoted_amount>0
       AND prior.held_node=NEW.held_node AND prior.customer_telegram_id=s.owner_telegram_id
       AND a.state='active' AND a.node_id=NEW.held_node AND a.quota_bytes=s.max_bytes
       AND (SELECT COUNT(*) FROM node_allocations WHERE subscription_id=s.id AND state IN ('reserved','active'))=1
   ) THEN RAISE(ABORT,'RENEWAL_NO_LONGER_ELIGIBLE') END;

 UPDATE node_allocations SET quota_bytes=quota_bytes+NEW.quoted_bytes
 WHERE subscription_id=NEW.renew_subscription_id AND node_id=NEW.held_node AND state='active';

 -- Extend only links still live when the renewal is applied, not revoked or expired links.
 UPDATE subscription_tokens SET expires_at=(
   SELECT expires_at+NEW.quoted_days*86400000 FROM subscriptions WHERE id=NEW.renew_subscription_id)
 WHERE subscription_id=NEW.renew_subscription_id AND revoked=0 AND expires_at>NEW.renew_applied_ms;

 UPDATE subscriptions
 SET max_bytes=max_bytes+NEW.quoted_bytes,expires_at=expires_at+NEW.quoted_days*86400000
 WHERE id=NEW.renew_subscription_id;

 UPDATE node_client_acks SET terms_observed_ms=NULL
 WHERE node_id=NEW.held_node AND subscription_id=NEW.renew_subscription_id;
END;

CREATE TRIGGER v2_notify_confirmed_renewal AFTER UPDATE OF state ON orders
WHEN OLD.state='provisioning' AND NEW.state='fulfilled' AND NEW.renew_subscription_id IS NOT NULL
BEGIN
 INSERT OR IGNORE INTO telegram_notifications(id,chat_id,body,due_ms)
 VALUES('renewal-active:'||NEW.id,NEW.customer_telegram_id,
   '✅ تمدید اشتراک اعمال شد. لینک قبلی تغییر نکرده و حجم باقی‌مانده به بستهٔ جدید اضافه شده است.',
   NEW.renew_applied_ms);
END;
