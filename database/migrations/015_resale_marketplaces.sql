BEGIN;

-- Reference the verified pass by its full generation and variant, including across chain resets.
ALTER TABLE ticket_deployments ADD CONSTRAINT ticket_deployments_resale_parent
    UNIQUE (id, deployment_id, variant, chain_id, genesis_block_hash, contract_address, administrator);

CREATE TABLE resale_marketplaces (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    deployment_id UUID NOT NULL,
    ticket_deployment_uuid UUID NOT NULL UNIQUE,
    ticket_deployment_id UUID NOT NULL,
    variant VARCHAR(10) NOT NULL CHECK (variant IN ('ERC721', 'ERC1155')),
    chain_id INTEGER NOT NULL CHECK (chain_id = 31337),
    genesis_block_hash VARCHAR(66) NOT NULL,
    ticket_address VARCHAR(42) NOT NULL,
    administrator VARCHAR(42) NOT NULL,
    contract_address VARCHAR(42) NOT NULL CHECK (
        contract_address ~ '^0x[0-9a-f]{40}$' AND contract_address <> '0x'||repeat('0',40)
        AND contract_address NOT IN (ticket_address, administrator)
    ),
    deployment_key VARCHAR(66) NOT NULL UNIQUE CHECK (
        deployment_key ~ '^0x[0-9a-f]{64}$' AND deployment_key <> '0x'||repeat('0',64)
    ),
    deployment_tx_hash VARCHAR(66) NOT NULL CHECK (deployment_tx_hash ~ '^0x[0-9a-f]{64}$'),
    deployment_block_number BIGINT NOT NULL CHECK (deployment_block_number > 0),
    deployment_block_hash VARCHAR(66) NOT NULL CHECK (deployment_block_hash ~ '^0x[0-9a-f]{64}$'),
    creation_bytecode_hash VARCHAR(66) NOT NULL CHECK (creation_bytecode_hash ~ '^0x[0-9a-f]{64}$'),
    runtime_bytecode_hash VARCHAR(66) NOT NULL CHECK (runtime_bytecode_hash ~ '^0x[0-9a-f]{64}$'),
    deployment_gas_used BIGINT NOT NULL CHECK (deployment_gas_used > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CHECK (deployment_id <> ticket_deployment_id),
    UNIQUE (deployment_id, variant),
    UNIQUE (chain_id, genesis_block_hash, contract_address, deployment_block_hash),
    UNIQUE (chain_id, genesis_block_hash, deployment_tx_hash, deployment_block_hash),
    FOREIGN KEY (ticket_deployment_uuid, ticket_deployment_id, variant, chain_id,
                 genesis_block_hash, ticket_address, administrator)
        REFERENCES ticket_deployments (id, deployment_id, variant, chain_id,
                 genesis_block_hash, contract_address, administrator)
);

CREATE FUNCTION reject_resale_marketplace_mutation() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Resale marketplace deployment evidence is immutable' USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER resale_marketplaces_immutable BEFORE UPDATE OR DELETE ON resale_marketplaces
    FOR EACH ROW EXECUTE FUNCTION reject_resale_marketplace_mutation();
CREATE TRIGGER resale_marketplaces_no_truncate BEFORE TRUNCATE ON resale_marketplaces
    FOR EACH STATEMENT EXECUTE FUNCTION reject_resale_marketplace_mutation();

COMMIT;
