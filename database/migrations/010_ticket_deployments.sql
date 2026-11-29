BEGIN;
-- 009 was reserved for the deferred assistance prototype. No dependency on it.
CREATE TABLE ticket_deployments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    deployment_id UUID NOT NULL,
    manager_deployment_uuid UUID NOT NULL UNIQUE,
    manager_contract_version SMALLINT NOT NULL DEFAULT 2 CHECK (manager_contract_version = 2),
    variant VARCHAR(10) NOT NULL CHECK (variant IN ('ERC721','ERC1155')),
    chain_id INTEGER NOT NULL CHECK (chain_id = 31337),
    manager_contract_address VARCHAR(42) NOT NULL CHECK (manager_contract_address ~ '^0x[0-9a-f]{40}$'),
    manager_deployment_block_hash VARCHAR(66) NOT NULL CHECK (manager_deployment_block_hash ~ '^0x[0-9a-f]{64}$'),
    contract_address VARCHAR(42) NOT NULL CHECK (contract_address ~ '^0x[0-9a-f]{40}$' AND contract_address <> manager_contract_address),
    genesis_block_hash VARCHAR(66) NOT NULL CHECK (genesis_block_hash ~ '^0x[0-9a-f]{64}$'),
    deployment_block_number BIGINT NOT NULL CHECK (deployment_block_number > 0),
    deployment_block_hash VARCHAR(66) NOT NULL CHECK (deployment_block_hash ~ '^0x[0-9a-f]{64}$'),
    deployment_tx_hash VARCHAR(66) NOT NULL CHECK (deployment_tx_hash ~ '^0x[0-9a-f]{64}$'),
    runtime_bytecode_hash VARCHAR(66) NOT NULL CHECK (runtime_bytecode_hash ~ '^0x[0-9a-f]{64}$'),
    creation_bytecode_hash VARCHAR(66) NOT NULL CHECK (creation_bytecode_hash ~ '^0x[0-9a-f]{64}$'),
    administrator VARCHAR(42) NOT NULL CHECK (administrator ~ '^0x[0-9a-f]{40}$'),
    deployment_gas_used NUMERIC NOT NULL CHECK (deployment_gas_used > 0 AND deployment_gas_used = trunc(deployment_gas_used)),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (deployment_id, variant),
    UNIQUE (chain_id, contract_address, genesis_block_hash, deployment_block_hash),
    UNIQUE (chain_id, deployment_tx_hash, genesis_block_hash, deployment_block_hash),
    FOREIGN KEY (manager_deployment_uuid, manager_contract_version, variant, chain_id, manager_contract_address, genesis_block_hash, manager_deployment_block_hash)
        REFERENCES blockchain_deployments (id, contract_version, variant, chain_id, contract_address, genesis_block_hash, deployment_block_hash)
);
CREATE FUNCTION reject_ticket_deployment_mutation() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Ticket deployment identity is immutable' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER ticket_deployments_immutable BEFORE UPDATE OR DELETE ON ticket_deployments
    FOR EACH ROW EXECUTE FUNCTION reject_ticket_deployment_mutation();
CREATE TRIGGER ticket_deployments_no_truncate BEFORE TRUNCATE ON ticket_deployments
    FOR EACH STATEMENT EXECUTE FUNCTION reject_ticket_deployment_mutation();
COMMIT;
