BEGIN;

-- A durable reconciliation job for each wallet and token variant.
-- No foreign key on wallet_address: an unlinked wallet may need revocation.
CREATE TABLE organizer_role_sync (
    wallet_address VARCHAR(42) NOT NULL
        CHECK (wallet_address ~ '^0x[0-9a-f]{40}$'),
    variant VARCHAR(10) NOT NULL CHECK (variant IN ('ERC721', 'ERC1155')),
    version BIGINT NOT NULL DEFAULT 1 CHECK (version > 0),
    status VARCHAR(16) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'SYNCED', 'RETRY')),
    observed_authorized BOOLEAN,
    contract_address VARCHAR(42),
    deployment_block_hash VARCHAR(66),
    checked_at TIMESTAMPTZ,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    last_error TEXT,
    PRIMARY KEY (wallet_address, variant)
);
CREATE INDEX organizer_role_sync_due ON organizer_role_sync (next_attempt_at);

-- Append one record for each attempted on-chain change. STARTED / UNKNOWN
-- are not proof that no transaction was submitted.
CREATE TABLE organizer_role_sync_attempts (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    wallet_address VARCHAR(42) NOT NULL,
    variant VARCHAR(10) NOT NULL,
    desired_authorized BOOLEAN NOT NULL,
    job_version BIGINT NOT NULL,
    contract_address VARCHAR(42) NOT NULL,
    deployment_block_hash VARCHAR(66) NOT NULL,
    transaction_hash VARCHAR(66),
    status VARCHAR(16) NOT NULL DEFAULT 'STARTED'
        CHECK (status IN ('STARTED', 'SUBMITTED', 'CONFIRMED', 'UNKNOWN', 'REVERTED')),
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    finished_at TIMESTAMPTZ,
    FOREIGN KEY (wallet_address, variant)
        REFERENCES organizer_role_sync(wallet_address, variant)
);
CREATE INDEX organizer_role_sync_attempts_wallet
    ON organizer_role_sync_attempts(wallet_address, variant, id DESC);

-- Recompute desired state when processing, not from stale queued commands.
CREATE VIEW organizer_role_sync_desired AS
SELECT j.*, COALESCE(u.status = 'ACTIVE' AND EXISTS (
    SELECT 1 FROM user_roles r
    WHERE r.user_id = u.id AND r.role_name = 'ORGANIZER'
), FALSE) AS desired_authorized
FROM organizer_role_sync j
LEFT JOIN wallet_links w ON w.address = j.wallet_address
LEFT JOIN users u ON u.id = w.user_id;

CREATE FUNCTION enqueue_organizer_wallet(p_wallet TEXT)
RETURNS VOID LANGUAGE SQL AS $$
    INSERT INTO organizer_role_sync (wallet_address, variant)
    SELECT LOWER(p_wallet), v.variant
    FROM (VALUES ('ERC721'), ('ERC1155')) AS v(variant)
    ON CONFLICT (wallet_address, variant) DO UPDATE
    SET version = organizer_role_sync.version + 1,
        status = 'PENDING', next_attempt_at = clock_timestamp(),
        last_error = NULL;
$$;

CREATE FUNCTION enqueue_organizer_user(p_user UUID)
RETURNS VOID LANGUAGE SQL AS $$
    SELECT enqueue_organizer_wallet(w.address)
    FROM wallet_links w WHERE w.user_id = p_user;
$$;

CREATE FUNCTION organizer_sync_role_trigger()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN
        IF OLD.role_name = 'ORGANIZER' THEN
            PERFORM enqueue_organizer_user(OLD.user_id);
        END IF;
    END IF;
    IF TG_OP <> 'DELETE' THEN
        IF NEW.role_name = 'ORGANIZER' THEN
            PERFORM enqueue_organizer_user(NEW.user_id);
        END IF;
    END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER organizer_sync_role_change
AFTER INSERT OR UPDATE OR DELETE ON user_roles
FOR EACH ROW EXECUTE FUNCTION organizer_sync_role_trigger();

CREATE FUNCTION organizer_sync_status_trigger()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    PERFORM enqueue_organizer_user(NEW.id);
    RETURN NULL;
END;
$$;
CREATE TRIGGER organizer_sync_status_change
AFTER UPDATE OF status ON users FOR EACH ROW
WHEN (OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION organizer_sync_status_trigger();

CREATE FUNCTION organizer_sync_wallet_trigger()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN
        PERFORM enqueue_organizer_wallet(OLD.address);
    END IF;
    IF TG_OP <> 'DELETE' THEN
        PERFORM enqueue_organizer_wallet(NEW.address);
    END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER organizer_sync_wallet_change
AFTER INSERT OR UPDATE OR DELETE ON wallet_links
FOR EACH ROW EXECUTE FUNCTION organizer_sync_wallet_trigger();

-- Bootstrap all existing wallet links, including ordinary customers.
INSERT INTO organizer_role_sync (wallet_address, variant)
SELECT w.address, v.variant FROM wallet_links w
CROSS JOIN (VALUES ('ERC721'), ('ERC1155')) AS v(variant)
ON CONFLICT DO NOTHING;

COMMIT;
