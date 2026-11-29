BEGIN;

-- Metadata and immutable creation intent. No private payment information.
CREATE TABLE events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organizer_user_id UUID NOT NULL REFERENCES users(id),
    organizer_wallet VARCHAR(42) NOT NULL CHECK (organizer_wallet ~ '^0x[0-9a-f]{40}$'),
    variant VARCHAR(10) NOT NULL CHECK (variant IN ('ERC721','ERC1155')),
    chain_id INTEGER NOT NULL CHECK (chain_id = 31337),
    contract_address VARCHAR(42) NOT NULL CHECK (contract_address ~ '^0x[0-9a-f]{40}$'),
    genesis_block_hash VARCHAR(66) NOT NULL CHECK (genesis_block_hash ~ '^0x[0-9a-f]{64}$'),
    deployment_block_hash VARCHAR(66) NOT NULL CHECK (deployment_block_hash ~ '^0x[0-9a-f]{64}$'),
    title VARCHAR(120) NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 120),
    venue VARCHAR(160) NOT NULL CHECK (char_length(btrim(venue)) BETWEEN 1 AND 160),
    description VARCHAR(2000) NOT NULL DEFAULT '',
    config JSONB NOT NULL CHECK (jsonb_typeof(config) = 'object'),
    creation_data TEXT NOT NULL CHECK (creation_data ~ '^0x[0-9a-f]+$'),
    event_id NUMERIC(78,0) CHECK (event_id > 0 AND event_id < 2::numeric ^ 256),
    creation_tx_hash VARCHAR(66) CHECK (creation_tx_hash ~ '^0x[0-9a-f]{64}$'),
    creation_block_number NUMERIC(78,0) CHECK (creation_block_number >= 0),
    creation_block_hash VARCHAR(66) CHECK (creation_block_hash ~ '^0x[0-9a-f]{64}$'),
    publication_tx_hash VARCHAR(66) CHECK (publication_tx_hash ~ '^0x[0-9a-f]{64}$'),
    publication_block_number NUMERIC(78,0) CHECK (publication_block_number >= 0),
    publication_block_hash VARCHAR(66) CHECK (publication_block_hash ~ '^0x[0-9a-f]{64}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CHECK ((event_id IS NULL AND creation_tx_hash IS NULL AND creation_block_number IS NULL AND creation_block_hash IS NULL)
        OR (event_id IS NOT NULL AND creation_tx_hash IS NOT NULL AND creation_block_number IS NOT NULL AND creation_block_hash IS NOT NULL)),
    CHECK ((publication_tx_hash IS NULL AND publication_block_number IS NULL AND publication_block_hash IS NULL)
        OR (event_id IS NOT NULL AND publication_tx_hash IS NOT NULL AND publication_block_number IS NOT NULL AND publication_block_hash IS NOT NULL)),
    UNIQUE (chain_id, contract_address, genesis_block_hash, deployment_block_hash, event_id),
    UNIQUE (chain_id, contract_address, genesis_block_hash, deployment_block_hash, creation_tx_hash),
    UNIQUE (chain_id, contract_address, genesis_block_hash, deployment_block_hash, publication_tx_hash)
);
CREATE INDEX events_owner_idx ON events(organizer_user_id, organizer_wallet, created_at DESC, id DESC);

-- Candidate hashes are evidence to investigate, not proof of success.
CREATE TABLE event_transaction_attempts (
    event_uuid UUID NOT NULL REFERENCES events(id),
    action VARCHAR(10) NOT NULL CHECK (action IN ('CREATE','PUBLISH')),
    tx_hash VARCHAR(66) NOT NULL CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
    status VARCHAR(12) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','CONFIRMED','REVERTED','REJECTED')),
    detail VARCHAR(300),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    checked_at TIMESTAMPTZ,
    PRIMARY KEY (event_uuid, action, tx_hash)
);
CREATE INDEX event_attempts_pending_idx ON event_transaction_attempts(event_uuid, action) WHERE status = 'PENDING';
COMMIT;
