BEGIN;
-- Entry continues to be operation zero. Every VIP redemption has its own challenge
-- and canonical receipt; old entry rows are preserved without rewriting evidence.
ALTER TABLE admission_challenges
 ADD COLUMN benefit_bit smallint NOT NULL DEFAULT 0 CHECK (benefit_bit IN (0,1,2,4,8,16,32)),
 ADD CONSTRAINT admission_challenge_operation_key UNIQUE (challenge,benefit_bit);
ALTER TABLE admission_redemption_receipts
 ADD COLUMN benefit_bit smallint NOT NULL DEFAULT 0 CHECK (benefit_bit IN (0,1,2,4,8,16,32)),
 ADD CONSTRAINT admission_receipt_operation_fk FOREIGN KEY (challenge,benefit_bit)
   REFERENCES admission_challenges(challenge,benefit_bit);
-- PostgreSQL truncates generated constraint names; find the old exact uniqueness
-- definition rather than guessing a name. Refuse an ambiguous/missing baseline.
DO $$
DECLARE old_key text;
BEGIN
 SELECT conname INTO STRICT old_key FROM pg_constraint
 WHERE conrelid='admission_redemption_receipts'::regclass AND contype='u'
   AND pg_get_constraintdef(oid)='UNIQUE (ticket_deployment_uuid, token_id)';
 EXECUTE format('ALTER TABLE admission_redemption_receipts DROP CONSTRAINT %I',old_key);
END $$;
ALTER TABLE admission_redemption_receipts
 ADD CONSTRAINT admission_receipt_ticket_operation_unique UNIQUE (ticket_deployment_uuid,token_id,benefit_bit);
-- No assistance requests, diagnoses, names, raw signatures, or calldata are added
-- to the challenge or receipt tables; assistance remains ownership-scoped.
COMMIT;
