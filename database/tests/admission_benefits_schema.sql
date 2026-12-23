BEGIN;
DO $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='admission_redemption_receipts'::regclass
  AND conname='admission_receipt_ticket_operation_unique'
  AND pg_get_constraintdef(oid)='UNIQUE (ticket_deployment_uuid, token_id, benefit_bit)')
 THEN RAISE EXCEPTION 'Missing one receipt per operation'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='admission_redemption_receipts'::regclass
  AND conname='admission_receipt_operation_fk' AND contype='f'
  AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (challenge, benefit_bit) REFERENCES admission_challenges%')
 THEN RAISE EXCEPTION 'Missing operation binding'; END IF;
 IF EXISTS(SELECT 1 FROM admission_redemption_receipts r JOIN admission_challenges c USING(challenge)
   WHERE r.benefit_bit<>c.benefit_bit)
 THEN RAISE EXCEPTION 'Receipt operation differs from challenge'; END IF;
 IF (SELECT count(*) FROM pg_trigger WHERE tgrelid='admission_challenges'::regclass AND NOT tgisinternal AND tgenabled='O')<>2
 THEN RAISE EXCEPTION 'Missing challenge immutability'; END IF;
 IF EXISTS(SELECT 1 FROM information_schema.columns WHERE table_name IN
  ('admission_challenges','admission_credential_claims','admission_credential_authorizations','admission_redemption_intents','admission_redemption_receipts')
  AND column_name IN ('assistance_mask','assistance_selections','medical_notes','signature','calldata'))
 THEN RAISE EXCEPTION 'Private support or raw authorization persisted in admission evidence'; END IF;
END $$;
ROLLBACK;
