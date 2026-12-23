BEGIN;
DO $$
DECLARE t text; changed bigint;
BEGIN
  FOREACH t IN ARRAY ARRAY['admission_redemption_intents','admission_redemption_receipts']
  LOOP
    IF to_regclass(t) IS NULL THEN RAISE EXCEPTION 'Missing table %',t; END IF;
    IF (SELECT count(*) FROM pg_trigger WHERE tgrelid=to_regclass(t) AND NOT tgisinternal AND tgenabled='O') <> 2
      THEN RAISE EXCEPTION 'Missing immutable evidence triggers on %',t; END IF;
    BEGIN
      EXECUTE format('UPDATE %I SET challenge=challenge',t);
      GET DIAGNOSTICS changed = ROW_COUNT;
      IF changed > 0 THEN RAISE EXCEPTION 'Evidence mutation unexpectedly succeeded'; END IF;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;
  BEGIN
    TRUNCATE admission_redemption_receipts,admission_redemption_intents;
    RAISE EXCEPTION 'Admission evidence truncation unexpectedly succeeded';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='admission_redemption_receipts'::regclass
    AND contype='u' AND pg_get_constraintdef(oid)='UNIQUE (ticket_deployment_uuid, token_id, benefit_bit)')
    THEN RAISE EXCEPTION 'Missing unique admission operation per ticket'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='admission_redemption_receipts'::regclass
    AND contype='u' AND pg_get_constraintdef(oid)='UNIQUE (controller_uuid, transaction_hash)')
    THEN RAISE EXCEPTION 'Missing unique transaction binding'; END IF;
  IF EXISTS(SELECT 1 FROM information_schema.columns WHERE table_name IN ('admission_redemption_intents','admission_redemption_receipts')
    AND column_name IN ('signature','raw_signature','calldata','signed_transaction','assistance_mask'))
    THEN RAISE EXCEPTION 'Do not store raw credential or assistance data'; END IF;
END $$;
ROLLBACK;
