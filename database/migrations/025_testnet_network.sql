BEGIN;
-- This migration is safe in existing Hardhat databases: their constraints remain
-- unchanged. Only the separately named, fresh testnet DB accepts chain 421614.
DO $$
DECLARE t text;
BEGIN
  IF current_database() <> 'proleticket_arbitrum_sepolia' THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM blockchain_deployments) OR EXISTS (SELECT 1 FROM events)
     OR EXISTS (SELECT 1 FROM users) THEN
    RAISE EXCEPTION 'Testnet network migration requires a fresh isolated database';
  END IF;
  FOREACH t IN ARRAY ARRAY['events','blockchain_deployments','ticket_deployments','resale_marketplaces','admission_controllers'] LOOP
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I',t,t||'_chain_id_check');
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (chain_id=421614)',t,t||'_chain_id_check');
  END LOOP;
  ALTER TABLE auth_nonces DROP CONSTRAINT auth_nonces_chain_id_check;
  ALTER TABLE auth_nonces ADD CONSTRAINT auth_nonces_chain_id_check CHECK (chain_id=421614);
  ALTER TABLE sessions ADD CONSTRAINT sessions_chain_id_check CHECK (chain_id=421614);
  ALTER TABLE admin_audit DROP CONSTRAINT admin_audit_actor_chain_id_check;
  ALTER TABLE admin_audit ADD CONSTRAINT admin_audit_actor_chain_id_check CHECK (actor_chain_id=421614);
  CREATE TABLE proleticket_network (singleton boolean PRIMARY KEY CHECK(singleton), chain_id integer NOT NULL CHECK(chain_id=421614));
  INSERT INTO proleticket_network VALUES (true,421614);
END $$;
COMMIT;
