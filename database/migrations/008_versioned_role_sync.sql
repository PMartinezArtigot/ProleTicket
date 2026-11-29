-- ProleTicket: additive deployment-specific organizer reconciliation queue.
-- Requires migrations 005 and 007. No blockchain calls or grants occur here.
BEGIN;

CREATE TABLE versioned_organizer_role_sync (
    wallet_address VARCHAR(42) NOT NULL
        CHECK (wallet_address ~ '^0x[0-9a-f]{40}$'),
    deployment_uuid UUID NOT NULL REFERENCES blockchain_deployments(id),
    version BIGINT NOT NULL DEFAULT 1 CHECK (version > 0),
    status VARCHAR(16) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','SYNCED','RETRY')),
    observed_authorized BOOLEAN,
    observed_block_number BIGINT CHECK (observed_block_number >= 0),
    observed_block_hash VARCHAR(66) CHECK (observed_block_hash ~ '^0x[0-9a-f]{64}$'),
    checked_at TIMESTAMPTZ,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    last_error TEXT CHECK (char_length(last_error) <= 1000),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (wallet_address, deployment_uuid),
    CHECK (num_nonnulls(observed_authorized, observed_block_number,
                        observed_block_hash, checked_at) IN (0,4)),
    CHECK (status <> 'SYNCED' OR
           (observed_authorized IS NOT NULL AND last_error IS NULL))
);
-- No wallet_links FK: an unlinked wallet may still need revocation.
CREATE INDEX versioned_role_sync_due_idx
    ON versioned_organizer_role_sync(deployment_uuid, next_attempt_at);

CREATE TABLE versioned_organizer_role_sync_attempts (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    wallet_address VARCHAR(42) NOT NULL,
    deployment_uuid UUID NOT NULL,
    job_version BIGINT NOT NULL CHECK (job_version > 0),
    desired_authorized BOOLEAN NOT NULL,
    transaction_hash VARCHAR(66) CHECK (transaction_hash ~ '^0x[0-9a-f]{64}$'),
    receipt_block_number BIGINT CHECK (receipt_block_number >= 0),
    receipt_block_hash VARCHAR(66) CHECK (receipt_block_hash ~ '^0x[0-9a-f]{64}$'),
    status VARCHAR(16) NOT NULL DEFAULT 'STARTED'
        CHECK (status IN ('STARTED','SUBMITTED','CONFIRMED','UNKNOWN','REVERTED')),
    error TEXT CHECK (char_length(error) <= 1000),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    finished_at TIMESTAMPTZ,
    FOREIGN KEY (wallet_address, deployment_uuid)
        REFERENCES versioned_organizer_role_sync(wallet_address, deployment_uuid),
    CHECK (num_nonnulls(receipt_block_number, receipt_block_hash) IN (0,2)),
    CHECK (receipt_block_hash IS NULL OR transaction_hash IS NOT NULL),
    CHECK (status NOT IN ('SUBMITTED','CONFIRMED','REVERTED') OR transaction_hash IS NOT NULL),
    CHECK (status NOT IN ('CONFIRMED','REVERTED') OR receipt_block_hash IS NOT NULL),
    CHECK ((status IN ('STARTED','SUBMITTED') AND finished_at IS NULL) OR
           (status IN ('CONFIRMED','UNKNOWN','REVERTED') AND finished_at IS NOT NULL)),
    CHECK (status <> 'STARTED' OR transaction_hash IS NULL),
    CHECK (status <> 'CONFIRMED' OR error IS NULL)
);
CREATE INDEX versioned_role_attempts_wallet_idx
    ON versioned_organizer_role_sync_attempts(wallet_address, deployment_uuid, id DESC);
CREATE UNIQUE INDEX versioned_role_attempts_hash_idx
    ON versioned_organizer_role_sync_attempts(deployment_uuid, transaction_hash)
    WHERE transaction_hash IS NOT NULL;

-- Do not allow registered contract identities to be rewritten in place.
-- A redeployment is represented by a new row, not an UPDATE.
CREATE FUNCTION guard_registered_deployment_identity() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW IS DISTINCT FROM OLD THEN
        RAISE EXCEPTION USING ERRCODE = '23514',
            MESSAGE = 'Registered deployment identity is immutable; insert a new deployment';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER registered_deployment_identity_guard
BEFORE UPDATE ON blockchain_deployments
FOR EACH ROW EXECUTE FUNCTION guard_registered_deployment_identity();

-- Current desired authorization is calculated from SQL, not a queued command.
-- The view intentionally includes historical deployments. Workers MUST restrict
-- writes to UUIDs independently validated against current manifests and RPC.
CREATE VIEW versioned_organizer_role_sync_desired AS
SELECT j.*, d.deployment_id, d.contract_version, d.variant, d.chain_id,
       d.contract_address, d.genesis_block_hash, d.deployment_block_hash,
       d.deployment_block_number, d.administrator,
       w.user_id,
       COALESCE(u.status = 'ACTIVE' AND EXISTS (
           SELECT 1 FROM user_roles r
           WHERE r.user_id = u.id AND r.role_name = 'ORGANIZER'
       ), FALSE) AS desired_authorized
FROM versioned_organizer_role_sync j
JOIN blockchain_deployments d ON d.id = j.deployment_uuid
LEFT JOIN wallet_links w ON w.address = j.wallet_address
LEFT JOIN users u ON u.id = w.user_id;

-- Called by the original enqueue function (and usable by future services).
-- Retain the last observation for diagnostics, but invalidate its sync status.
CREATE FUNCTION enqueue_versioned_organizer_wallet(p_wallet TEXT)
RETURNS VOID LANGUAGE SQL AS $$
    INSERT INTO versioned_organizer_role_sync(wallet_address, deployment_uuid)
    SELECT lower(p_wallet), d.id FROM blockchain_deployments d ORDER BY d.id
    ON CONFLICT (wallet_address, deployment_uuid) DO UPDATE
    SET version = versioned_organizer_role_sync.version + 1,
        status = 'PENDING', next_attempt_at = clock_timestamp(), last_error = NULL;
$$;

-- Preserve migration 005 behavior exactly, then enqueue the new jobs in the
-- same transaction. Existing role/status/wallet triggers call this function.
CREATE OR REPLACE FUNCTION enqueue_organizer_wallet(p_wallet TEXT)
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO organizer_role_sync(wallet_address, variant)
    SELECT lower(p_wallet), v.variant
    FROM (VALUES ('ERC721'), ('ERC1155')) AS v(variant)
    ON CONFLICT (wallet_address, variant) DO UPDATE
    SET version = organizer_role_sync.version + 1,
        status = 'PENDING', next_attempt_at = clock_timestamp(), last_error = NULL;

    PERFORM enqueue_versioned_organizer_wallet(p_wallet);
END $$;

-- Idempotent inventory repair. Include old unlinked/discovered wallets, not
-- just present wallet links. Does not copy any old observed state or receipts.
-- Invoke on each verified deployment during future worker startup/cycles:
-- concurrent wallet registration and registry import can miss a pair until
-- both transactions are committed. This function repairs that gap.
CREATE FUNCTION seed_versioned_organizer_jobs(p_deployment UUID)
RETURNS BIGINT LANGUAGE plpgsql AS $$
DECLARE inserted BIGINT;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM blockchain_deployments WHERE id = p_deployment) THEN
        RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'Unknown deployment UUID';
    END IF;
    INSERT INTO versioned_organizer_role_sync(wallet_address, deployment_uuid)
    SELECT known.wallet_address, p_deployment
    FROM (
        SELECT address AS wallet_address FROM wallet_links
        UNION SELECT wallet_address FROM organizer_role_sync
        UNION SELECT wallet_address FROM versioned_organizer_role_sync
    ) AS known
    ORDER BY known.wallet_address
    ON CONFLICT (wallet_address, deployment_uuid) DO NOTHING;
    GET DIAGNOSTICS inserted = ROW_COUNT;
    RETURN inserted;
END $$;

CREATE FUNCTION versioned_organizer_deployment_insert()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    PERFORM seed_versioned_organizer_jobs(NEW.id);
    RETURN NULL;
END $$;
CREATE TRIGGER versioned_organizer_deployment_added
AFTER INSERT ON blockchain_deployments
FOR EACH ROW EXECUTE FUNCTION versioned_organizer_deployment_insert();

-- Initial migration: preserve the old queue and history; every new job starts
-- PENDING and unobserved, even for v1. A worker must verify fresh chain state.
DO $$
DECLARE dep UUID;
BEGIN
    FOR dep IN SELECT id FROM blockchain_deployments ORDER BY id LOOP
        PERFORM seed_versioned_organizer_jobs(dep);
    END LOOP;
END $$;

COMMIT;
