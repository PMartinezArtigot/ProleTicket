BEGIN;
-- Bind the intent to the existing immutable challenge, claim and authorization.
ALTER TABLE admission_challenges ADD CONSTRAINT admission_challenge_deployment_key
    UNIQUE (challenge,controller_uuid,ticket_deployment_uuid);
ALTER TABLE admission_credential_claims ADD CONSTRAINT admission_claim_token_key
    UNIQUE (challenge,token_id);

CREATE TABLE admission_redemption_intents (
    challenge VARCHAR(66) PRIMARY KEY REFERENCES admission_credential_authorizations(challenge),
    controller_uuid UUID NOT NULL,
    ticket_deployment_uuid UUID NOT NULL,
    token_id NUMERIC(78,0) NOT NULL CHECK (token_id > 0 AND token_id < 2::numeric ^ 256),
    calldata_hash VARCHAR(66) NOT NULL CHECK (calldata_hash ~ '^0x[0-9a-f]{64}$'),
    prepared_block_number BIGINT NOT NULL CHECK (prepared_block_number > 0),
    prepared_block_hash VARCHAR(66) NOT NULL CHECK (prepared_block_hash ~ '^0x[0-9a-f]{64}$'),
    prepared_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (challenge,controller_uuid,ticket_deployment_uuid,token_id),
    FOREIGN KEY (challenge,controller_uuid,ticket_deployment_uuid)
      REFERENCES admission_challenges(challenge,controller_uuid,ticket_deployment_uuid),
    FOREIGN KEY (challenge,token_id) REFERENCES admission_credential_claims(challenge,token_id)
);
CREATE INDEX admission_intents_ticket_idx ON admission_redemption_intents(ticket_deployment_uuid,token_id);

-- Only successful, exact, canonical entry receipts are persisted here.
-- An attempted/reverted/unmined transaction is never an admission record.
CREATE TABLE admission_redemption_receipts (
    challenge VARCHAR(66) PRIMARY KEY,
    controller_uuid UUID NOT NULL,
    ticket_deployment_uuid UUID NOT NULL,
    token_id NUMERIC(78,0) NOT NULL,
    transaction_hash VARCHAR(66) NOT NULL CHECK (transaction_hash ~ '^0x[0-9a-f]{64}$'),
    receipt_block_number BIGINT NOT NULL CHECK (receipt_block_number > 0),
    receipt_block_hash VARCHAR(66) NOT NULL CHECK (receipt_block_hash ~ '^0x[0-9a-f]{64}$'),
    chain_timestamp BIGINT NOT NULL CHECK (chain_timestamp > 0),
    redemption_log_index INTEGER NOT NULL CHECK (redemption_log_index >= 0),
    admission_log_index INTEGER NOT NULL CHECK (admission_log_index > redemption_log_index),
    reconciled_by UUID NOT NULL REFERENCES users(id),
    reconciled_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (challenge,controller_uuid,ticket_deployment_uuid,token_id)
      REFERENCES admission_redemption_intents(challenge,controller_uuid,ticket_deployment_uuid,token_id),
    UNIQUE (ticket_deployment_uuid,token_id),
    UNIQUE (controller_uuid,transaction_hash)
);
CREATE TRIGGER admission_intent_immutable BEFORE UPDATE OR DELETE ON admission_redemption_intents
    FOR EACH ROW EXECUTE FUNCTION reject_admission_credential_mutation();
CREATE TRIGGER admission_intent_no_truncate BEFORE TRUNCATE ON admission_redemption_intents
    FOR EACH STATEMENT EXECUTE FUNCTION reject_admission_credential_mutation();
CREATE TRIGGER admission_receipt_immutable BEFORE UPDATE OR DELETE ON admission_redemption_receipts
    FOR EACH ROW EXECUTE FUNCTION reject_admission_credential_mutation();
CREATE TRIGGER admission_receipt_no_truncate BEFORE TRUNCATE ON admission_redemption_receipts
    FOR EACH STATEMENT EXECUTE FUNCTION reject_admission_credential_mutation();
COMMIT;
