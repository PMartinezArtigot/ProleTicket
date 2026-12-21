BEGIN;
SET LOCAL lock_timeout='5s';
-- Run with API and relayers stopped. The same receipt transaction posts the
-- immutable mock credit and any refund. No external payout or payment is made.
LOCK TABLE resale_reservations IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE resale_financial_postings (
 reservation_uuid uuid PRIMARY KEY REFERENCES resale_mock_payments(reservation_uuid),
 outcome text NOT NULL CHECK(outcome IN ('COMPLETED','REVERSED')),
 captured_minor bigint NOT NULL CHECK(captured_minor>0),
 seller_credit_minor bigint NOT NULL CHECK(seller_credit_minor>=0),
 gas_refund_minor bigint NOT NULL CHECK(gas_refund_minor>=0),
 reversal_minor bigint NOT NULL CHECK(reversal_minor>=0),
 admin_revenue_minor bigint NOT NULL CHECK(admin_revenue_minor>=0),
 listing_recovery_minor bigint NOT NULL CHECK(listing_recovery_minor>=0),
 operation_gas_cost_minor bigint NOT NULL CHECK(operation_gas_cost_minor>=0),
 settled_at timestamptz NOT NULL,
 CHECK(captured_minor>=seller_credit_minor+gas_refund_minor+reversal_minor+admin_revenue_minor+listing_recovery_minor),
 CHECK((outcome='REVERSED' AND reversal_minor=captured_minor) OR
       (outcome='COMPLETED' AND reversal_minor=0))
);

-- Canonical receipts and immutable captured quotes are the only sources.
-- Successful operation: return unused gas budget, credit the exact sale
-- price to the seller, recover listing sponsorship only on a completed BUY.
-- A reverted operation costs the platform gas, with a full mock reversal.
CREATE VIEW resale_financial_evidence AS
 SELECT r.id AS reservation_uuid,r.status AS outcome,p.amount_minor AS captured_minor,
  CASE WHEN r.status='COMPLETED' AND r.kind='BUY' THEN q.price_minor ELSE 0 END AS seller_credit_minor,
  CASE WHEN r.status='COMPLETED' THEN greatest(q.gas_fee_minor-g.cost_minor,0) ELSE 0 END AS gas_refund_minor,
  CASE WHEN r.status='REVERSED' THEN p.amount_minor ELSE 0 END AS reversal_minor,
  CASE WHEN r.status='COMPLETED' THEN q.admin_minor ELSE 0 END AS admin_revenue_minor,
  CASE WHEN r.status='COMPLETED' THEN g.recovered_listing_minor ELSE 0 END AS listing_recovery_minor,
  coalesce(g.cost_minor,0) AS operation_gas_cost_minor,
  CASE WHEN r.status='COMPLETED' THEN a.finished_at ELSE v.reversed_at END AS settled_at
 FROM resale_reservations r
 JOIN resale_mock_payments p ON p.reservation_uuid=r.id AND p.decision='CAPTURED'
 JOIN resale_fee_quotes q ON q.id=p.quote_uuid AND q.reservation_uuid=r.id
 JOIN resale_listings l ON l.id=r.listing_uuid
 LEFT JOIN resale_transaction_attempts a ON a.reservation_uuid=r.id AND a.listing_uuid=l.id AND a.operation=r.kind
 LEFT JOIN platform_gas_ledger g ON g.attempt_uuid=a.id
 LEFT JOIN resale_payment_reversals v ON v.reservation_uuid=r.id
 WHERE (
   r.status='COMPLETED' AND a.status='CONFIRMED' AND g.attempt_uuid IS NOT NULL AND v.reservation_uuid IS NULL
   AND (r.kind<>'BUY' OR (q.price_minor=l.price_minor AND g.recovered_listing_minor=q.listing_allocation_minor))
 ) OR (
   r.status='REVERSED' AND (
     (v.reason='VERIFIED_REVERT' AND a.status='REVERTED' AND g.attempt_uuid IS NOT NULL)
     OR (v.reason='EXPIRED_BEFORE_SIGNING' AND a.id IS NULL)
   )
 );

CREATE FUNCTION guard_resale_financial_posting() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expected resale_financial_postings%ROWTYPE;
BEGIN
 SELECT * INTO expected FROM resale_financial_evidence WHERE reservation_uuid=NEW.reservation_uuid;
 IF NOT FOUND OR to_jsonb(expected) IS DISTINCT FROM to_jsonb(NEW) THEN
   RAISE EXCEPTION 'Financial posting requires matching final receipt or reversal' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER resale_finance_guard BEFORE INSERT ON resale_financial_postings
 FOR EACH ROW EXECUTE FUNCTION guard_resale_financial_posting();
CREATE TRIGGER resale_finance_retention BEFORE UPDATE OR DELETE ON resale_financial_postings
 FOR EACH ROW EXECUTE FUNCTION resale_reject_change();
CREATE TRIGGER resale_finance_no_truncate BEFORE TRUNCATE ON resale_financial_postings
 FOR EACH STATEMENT EXECUTE FUNCTION resale_reject_change();

CREATE FUNCTION apply_resale_financial_posting() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.status IN ('COMPLETED','REVERSED') AND OLD.status IS DISTINCT FROM NEW.status THEN
   INSERT INTO resale_financial_postings SELECT * FROM resale_financial_evidence WHERE reservation_uuid=NEW.id;
   IF NOT FOUND THEN RAISE EXCEPTION 'Final reservation lacks financial evidence' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER resale_financial_final AFTER UPDATE OF status ON resale_reservations
 FOR EACH ROW EXECUTE FUNCTION apply_resale_financial_posting();

-- Backfill prior validated history. These are historical simulated credits,
-- not instructions to pay real money. Abort migration if evidence is missing.
INSERT INTO resale_financial_postings SELECT * FROM resale_financial_evidence;
DO $$ BEGIN
 IF EXISTS(
   SELECT 1 FROM resale_reservations r LEFT JOIN resale_financial_postings f ON f.reservation_uuid=r.id
   WHERE r.status IN ('COMPLETED','REVERSED') AND f.reservation_uuid IS NULL
 ) THEN RAISE EXCEPTION 'Historical final reservation lacks financial evidence'; END IF;
END $$;

-- Admin/QA reconciliation by deployment generation. Charges in flight are
-- liabilities, not income. Gas on LIST, BUY and CANCEL is counted once each.
CREATE VIEW resale_financial_overview AS
 WITH receipts AS (
  SELECT a.deployment_id,sum(g.cost_minor) AS gas_cost_minor,sum(g.actual_gas_wei) AS gas_wei,
   sum(g.cost_minor) FILTER(WHERE a.operation='LIST') AS listing_gas_cost_minor
  FROM platform_gas_ledger g JOIN resale_transaction_attempts a ON a.id=g.attempt_uuid GROUP BY a.deployment_id
 ), payments AS (
  SELECT m.deployment_id,
   sum(p.amount_minor) FILTER(WHERE p.decision='CAPTURED') AS captured_minor,
   sum(p.amount_minor) FILTER(WHERE r.status='CAPTURED') AS pending_minor,
   sum(f.seller_credit_minor) AS seller_credit_minor,sum(f.gas_refund_minor) AS gas_refund_minor,
   sum(f.reversal_minor) AS reversal_minor,sum(f.admin_revenue_minor) AS admin_revenue_minor,
   sum(f.listing_recovery_minor) AS listing_recovery_minor
  FROM resale_mock_payments p JOIN resale_reservations r ON r.id=p.reservation_uuid
  JOIN resale_listings l ON l.id=r.listing_uuid JOIN resale_marketplaces m ON m.id=l.marketplace_uuid
  LEFT JOIN resale_financial_postings f ON f.reservation_uuid=r.id GROUP BY m.deployment_id
 ), totals AS (
  SELECT d.deployment_id,coalesce(p.captured_minor,0) AS captured_minor,coalesce(p.pending_minor,0) AS pending_minor,
   coalesce(p.seller_credit_minor,0) AS seller_credit_minor,coalesce(p.gas_refund_minor,0) AS gas_refund_minor,
   coalesce(p.reversal_minor,0) AS reversal_minor,coalesce(p.admin_revenue_minor,0) AS admin_revenue_minor,
   coalesce(p.listing_recovery_minor,0) AS listing_recovery_minor,coalesce(g.gas_cost_minor,0) AS gas_cost_minor,
   coalesce(g.listing_gas_cost_minor,0) AS listing_gas_cost_minor,coalesce(g.gas_wei,0) AS actual_gas_wei
  FROM (SELECT DISTINCT deployment_id FROM resale_marketplaces) d
  LEFT JOIN receipts g USING(deployment_id) LEFT JOIN payments p USING(deployment_id)
 )
 SELECT *,listing_gas_cost_minor-listing_recovery_minor AS unrecovered_listing_minor,
  captured_minor-pending_minor-seller_credit_minor-gas_refund_minor-reversal_minor-gas_cost_minor AS platform_net_minor
 FROM totals;

-- Private activity projection. Each role gets its own entry; no wallet,
-- signature, accessibility data, or counterparty payment reference is exposed by the API.
CREATE VIEW resale_financial_history AS
 SELECT 'PAYMENT:'||r.id::text AS entry_id,p.created_at AS occurred_at,r.actor_user_id AS user_id,
  r.actor_wallet AS wallet,l.id AS listing_id,r.id AS reservation_id,r.kind AS kind,r.status,
  p.mock_reference AS payment_reference,q.price_minor,q.gas_fee_minor AS gas_budget_minor,
  coalesce(f.operation_gas_cost_minor,0) AS gas_cost_minor,coalesce(f.admin_revenue_minor,0) AS admin_minor,
  coalesce(f.listing_recovery_minor,0) AS listing_recovery_minor,
  CASE WHEN p.decision='CAPTURED' THEN p.amount_minor ELSE 0 END AS charged_minor,
  coalesce(f.gas_refund_minor,0) AS gas_refund_minor,coalesce(f.reversal_minor,0) AS reversal_minor,
  0::bigint AS seller_credit_minor
 FROM resale_mock_payments p JOIN resale_reservations r ON r.id=p.reservation_uuid
 JOIN resale_listings l ON l.id=r.listing_uuid JOIN resale_fee_quotes q ON q.id=p.quote_uuid
 LEFT JOIN resale_financial_postings f ON f.reservation_uuid=r.id
 UNION ALL
 SELECT 'SALE:'||r.id::text,f.settled_at,l.seller_user_id,l.seller_wallet,l.id,r.id,'SALE','COMPLETED',
  NULL::uuid,l.price_minor,0,0,0,0,0,0,0,f.seller_credit_minor
 FROM resale_financial_postings f JOIN resale_reservations r ON r.id=f.reservation_uuid
 JOIN resale_listings l ON l.id=r.listing_uuid WHERE r.kind='BUY' AND f.outcome='COMPLETED'
 UNION ALL
 SELECT 'LIST:'||l.id::text,l.created_at,l.seller_user_id,l.seller_wallet,l.id,NULL::uuid,'LIST',l.status,
  NULL::uuid,l.price_minor,0,g.cost_minor,0,coalesce((
   SELECT sum(f.listing_recovery_minor)::bigint FROM resale_financial_postings f
   JOIN resale_reservations r ON r.id=f.reservation_uuid WHERE r.listing_uuid=l.id
  ),0),0,0,0,0
 FROM resale_listings l JOIN resale_transaction_attempts a ON a.listing_uuid=l.id AND a.operation='LIST'
 JOIN platform_gas_ledger g ON g.attempt_uuid=a.id;

COMMIT;
