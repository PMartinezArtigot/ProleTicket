BEGIN;
DO $$
DECLARE t text; changed bigint;
BEGIN
  FOREACH t IN ARRAY ARRAY['admission_challenges','admission_credential_claims','admission_credential_authorizations']
  LOOP
    IF to_regclass(t) IS NULL THEN RAISE EXCEPTION 'Missing table %',t; END IF;
    IF (SELECT count(*) FROM pg_trigger WHERE tgrelid=to_regclass(t) AND NOT tgisinternal AND tgenabled='O') <> 2
      THEN RAISE EXCEPTION 'Missing immutable evidence triggers on %',t; END IF;
    -- When populated, evidence cannot be edited or deleted. Empty installations also pass.
    IF EXISTS (SELECT 1 FROM pg_class WHERE oid=to_regclass(t)) THEN
      BEGIN
        EXECUTE format('UPDATE %I SET challenge=challenge',t);
        GET DIAGNOSTICS changed = ROW_COUNT;
        IF changed > 0 THEN RAISE EXCEPTION 'Evidence mutation unexpectedly succeeded'; END IF;
      EXCEPTION WHEN check_violation THEN NULL;
      END;
    END IF;
  END LOOP;
  BEGIN
    -- S4-05 adds child tables; explicitly include the complete FK tree so that
    -- this still tests our immutable-evidence trigger, not PostgreSQL's FK error.
    IF to_regclass('admission_redemption_intents') IS NOT NULL THEN
      TRUNCATE admission_redemption_receipts, admission_redemption_intents,
               admission_credential_authorizations, admission_credential_claims, admission_challenges;
    ELSE
      TRUNCATE admission_credential_authorizations, admission_credential_claims, admission_challenges;
    END IF;
    RAISE EXCEPTION 'Admission evidence truncation unexpectedly succeeded';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  IF EXISTS(SELECT 1 FROM information_schema.columns WHERE table_name='admission_credential_authorizations' AND column_name='signature')
    THEN RAISE EXCEPTION 'Raw signatures must not be stored'; END IF;
END $$;
ROLLBACK;
