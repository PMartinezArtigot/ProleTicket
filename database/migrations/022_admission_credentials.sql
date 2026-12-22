BEGIN;
CREATE TABLE admission_challenges (
    challenge VARCHAR(66) PRIMARY KEY CHECK (challenge ~ '^0x[0-9a-f]{64}$' AND challenge <> '0x'||repeat('0',64)),
    event_uuid UUID NOT NULL,
    manager_deployment_uuid UUID NOT NULL,
    event_id NUMERIC(78,0) NOT NULL CHECK (event_id > 0 AND event_id < 2::numeric ^ 256),
    controller_uuid UUID NOT NULL REFERENCES admission_controllers(id),
    ticket_deployment_uuid UUID NOT NULL REFERENCES ticket_deployments(id),
    scanner_user_id UUID NOT NULL REFERENCES users(id),
    scanner_wallet VARCHAR(42) NOT NULL CHECK (scanner_wallet ~ '^0x[0-9a-f]{40}$' AND scanner_wallet <> '0x'||repeat('0',40)),
    assignment_uuid UUID NOT NULL REFERENCES venue_staff_permission_evidence(id),
    issued_at_chain BIGINT NOT NULL CHECK (issued_at_chain > 0),
    deadline_chain BIGINT NOT NULL,
    created_block_number BIGINT NOT NULL CHECK (created_block_number > 0),
    created_block_hash VARCHAR(66) NOT NULL CHECK (created_block_hash ~ '^0x[0-9a-f]{64}$'),
    created_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    CHECK (deadline_chain > issued_at_chain AND deadline_chain - issued_at_chain <= 120),
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '120 seconds'),
    FOREIGN KEY (event_uuid, manager_deployment_uuid, event_id)
      REFERENCES events(id, deployment_uuid, event_id)
);
CREATE INDEX admission_challenges_scanner_idx ON admission_challenges(scanner_user_id, event_uuid, expires_at);
CREATE TABLE admission_credential_claims (
    challenge VARCHAR(66) PRIMARY KEY REFERENCES admission_challenges(challenge),
    primary_order_uuid UUID NOT NULL REFERENCES primary_orders(id),
    owner_user_id UUID NOT NULL REFERENCES users(id),
    owner_wallet VARCHAR(42) NOT NULL CHECK (owner_wallet ~ '^0x[0-9a-f]{40}$' AND owner_wallet <> '0x'||repeat('0',40)),
    owner_generation BIGINT NOT NULL CHECK (owner_generation >= 0),
    token_id NUMERIC(78,0) NOT NULL CHECK (token_id > 0 AND token_id < 2::numeric ^ 256),
    credential_digest VARCHAR(66) NOT NULL UNIQUE CHECK (credential_digest ~ '^0x[0-9a-f]{64}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX admission_claims_order_idx ON admission_credential_claims(primary_order_uuid);
-- A signed claim is not an admission receipt. Store only a signature hash, not the signature.
CREATE TABLE admission_credential_authorizations (
    challenge VARCHAR(66) PRIMARY KEY REFERENCES admission_credential_claims(challenge),
    signature_hash VARCHAR(66) NOT NULL CHECK (signature_hash ~ '^0x[0-9a-f]{64}$'),
    authorized_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION reject_admission_credential_mutation() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Admission challenge and credential evidence is immutable' USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER admission_challenge_immutable BEFORE UPDATE OR DELETE ON admission_challenges
    FOR EACH ROW EXECUTE FUNCTION reject_admission_credential_mutation();
CREATE TRIGGER admission_challenge_no_truncate BEFORE TRUNCATE ON admission_challenges
    FOR EACH STATEMENT EXECUTE FUNCTION reject_admission_credential_mutation();
CREATE TRIGGER admission_claim_immutable BEFORE UPDATE OR DELETE ON admission_credential_claims
    FOR EACH ROW EXECUTE FUNCTION reject_admission_credential_mutation();
CREATE TRIGGER admission_claim_no_truncate BEFORE TRUNCATE ON admission_credential_claims
    FOR EACH STATEMENT EXECUTE FUNCTION reject_admission_credential_mutation();
CREATE TRIGGER admission_authorization_immutable BEFORE UPDATE OR DELETE ON admission_credential_authorizations
    FOR EACH ROW EXECUTE FUNCTION reject_admission_credential_mutation();
CREATE TRIGGER admission_authorization_no_truncate BEFORE TRUNCATE ON admission_credential_authorizations
    FOR EACH STATEMENT EXECUTE FUNCTION reject_admission_credential_mutation();
COMMIT;
