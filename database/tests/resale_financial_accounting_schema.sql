BEGIN;
DO $$
BEGIN
 IF EXISTS(
  (SELECT * FROM resale_financial_evidence EXCEPT SELECT * FROM resale_financial_postings)
  UNION ALL
  (SELECT * FROM resale_financial_postings EXCEPT SELECT * FROM resale_financial_evidence)
 ) THEN RAISE EXCEPTION 'Financial posting differs from receipt/payment evidence'; END IF;
 IF EXISTS(SELECT 1 FROM resale_reservations r LEFT JOIN resale_financial_postings f ON f.reservation_uuid=r.id
  WHERE (r.status IN ('COMPLETED','REVERSED')) IS DISTINCT FROM (f.reservation_uuid IS NOT NULL))
 THEN RAISE EXCEPTION 'Missing or premature posting'; END IF;
 IF EXISTS(SELECT 1 FROM resale_financial_overview WHERE unrecovered_listing_minor<0 OR
  platform_net_minor<>captured_minor-pending_minor-seller_credit_minor-gas_refund_minor-reversal_minor-gas_cost_minor)
 THEN RAISE EXCEPTION 'Invalid platform reconciliation'; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='resale_reservations'::regclass
  AND tgname='resale_financial_final' AND tgenabled='O')
 THEN RAISE EXCEPTION 'Missing financial posting trigger'; END IF;
 IF (SELECT count(*) FROM pg_trigger WHERE tgrelid='resale_financial_postings'::regclass
  AND tgname IN ('resale_finance_guard','resale_finance_retention','resale_finance_no_truncate') AND tgenabled='O')<>3
 THEN RAISE EXCEPTION 'Missing financial retention guards'; END IF;
 RAISE NOTICE 'S3-11 schema, final evidence, posting retention and platform reconciliation passed';
END $$;
ROLLBACK;
