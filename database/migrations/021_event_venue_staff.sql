BEGIN;

-- Exact event and generation binding. No changes to existing events or global RBAC.
ALTER TABLE events ADD CONSTRAINT events_staff_scope_key UNIQUE (id, deployment_uuid, event_id);

-- Append-only verified ScannerAuthorized evidence. Current eligibility is NOT stored
-- as a Boolean: it depends on live permission, the latest log and active staff RBAC.
CREATE TABLE venue_staff_permission_evidence (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_uuid UUID NOT NULL,
    manager_deployment_uuid UUID NOT NULL,
    event_id NUMERIC(78,0) NOT NULL CHECK (event_id > 0 AND event_id < 2::numeric ^ 256),
    staff_wallet VARCHAR(42) NOT NULL CHECK (staff_wallet ~ '^0x[0-9a-f]{40}$' AND staff_wallet <> '0x'||repeat('0',40)),
    staff_user_id UUID REFERENCES users(id),
    approved BOOLEAN NOT NULL,
    tx_hash VARCHAR(66) NOT NULL CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
    block_number BIGINT NOT NULL CHECK (block_number > 0),
    block_hash VARCHAR(66) NOT NULL CHECK (block_hash ~ '^0x[0-9a-f]{64}$'),
    log_index INTEGER NOT NULL CHECK (log_index >= 0),
    tx_sender VARCHAR(42) NOT NULL CHECK (tx_sender ~ '^0x[0-9a-f]{40}$'),
    recorded_by UUID NOT NULL REFERENCES users(id),
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CHECK (NOT approved OR staff_user_id IS NOT NULL),
    UNIQUE (manager_deployment_uuid, tx_hash, log_index),
    UNIQUE (event_uuid, block_number, log_index),
    FOREIGN KEY (event_uuid, manager_deployment_uuid, event_id)
      REFERENCES events(id, deployment_uuid, event_id),
    FOREIGN KEY (manager_deployment_uuid) REFERENCES blockchain_deployments(id)
);
CREATE INDEX venue_staff_event_wallet_idx
    ON venue_staff_permission_evidence(event_uuid, staff_wallet, block_number DESC, log_index DESC);

CREATE VIEW event_venue_staff_assignments AS
SELECT DISTINCT ON (event_uuid, staff_wallet) *
FROM venue_staff_permission_evidence
ORDER BY event_uuid, staff_wallet, block_number DESC, log_index DESC;

CREATE FUNCTION reject_venue_staff_evidence_mutation() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Venue staff permission evidence is immutable' USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER venue_staff_evidence_immutable BEFORE UPDATE OR DELETE ON venue_staff_permission_evidence
    FOR EACH ROW EXECUTE FUNCTION reject_venue_staff_evidence_mutation();
CREATE TRIGGER venue_staff_evidence_no_truncate BEFORE TRUNCATE ON venue_staff_permission_evidence
    FOR EACH STATEMENT EXECUTE FUNCTION reject_venue_staff_evidence_mutation();

COMMIT;
