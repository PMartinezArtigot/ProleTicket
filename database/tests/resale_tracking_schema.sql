-- Exercise deployed metadata and exact numeric arithmetic, without production fixture rows.
BEGIN;
DO $$
DECLARE t text;
BEGIN
 FOREACH t IN ARRAY ARRAY['resale_listings','resale_reservations','resale_orders','resale_cancellations',
   'resale_fee_quotes','resale_mock_payments','resale_transaction_attempts','resale_payment_reversals',
   'platform_gas_ledger'] LOOP
   IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid=t::regclass AND tgname='resale_retention' AND tgenabled='O')
      OR NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid=t::regclass AND tgname='resale_no_truncate' AND tgenabled='O')
   THEN RAISE EXCEPTION 'Missing retention guards for %',t; END IF;
 END LOOP;
 FOREACH t IN ARRAY ARRAY['resale_live_token','resale_one_sale_per_owner','resale_exclusive_hold',
   'resale_one_completion','resale_signer_busy','resale_one_registration'] LOOP
   IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=t::regclass AND indisunique AND indisvalid)
   THEN RAISE EXCEPTION 'Missing unique index %',t; END IF;
 END LOOP;
 IF resale_gas_minor(1,1,0)<>1 OR resale_gas_minor(500000000000000,300000,2000)<>180
    OR resale_gas_minor(0,300000,0)<>0 OR resale_gas_minor(1000000000000000001,1,0)<>2
 THEN RAISE EXCEPTION 'Gas conversion mismatch'; END IF;
 PERFORM 'finalize_resale_attempt(uuid,text,text,bigint,text,bigint,bigint,integer,integer)'::regprocedure;
 PERFORM 'expire_resale_listing(uuid)'::regprocedure;
 PERFORM 1 FROM resale_available_listings LIMIT 0;
 PERFORM 1 FROM resale_ownership_history LIMIT 0;
 RAISE NOTICE 'S3-03 resale tracking schema checks passed';
END $$;
ROLLBACK;
