BEGIN;
DO $$
DECLARE n integer;
BEGIN
  IF current_database() <> 'proleticket_arbitrum_sepolia' THEN
    RAISE EXCEPTION 'Run only against the isolated testnet database';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM proleticket_network WHERE singleton AND chain_id = 421614) THEN
    RAISE EXCEPTION 'Missing network marker';
  END IF;
  SELECT count(*) INTO n FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname IN ('events','blockchain_deployments','ticket_deployments','resale_marketplaces','admission_controllers','sessions','auth_nonces','admin_audit')
      AND c.contype = 'c' AND pg_get_constraintdef(c.oid) ~ '(actor_)?chain_id = 421614';
  IF n <> 8 THEN RAISE EXCEPTION 'Missing chain restriction: % of 8', n; END IF;
  INSERT INTO auth_nonces(challenge_hash,nonce,wallet_address,chain_id,message,expires_at)
    VALUES(repeat('a',64),'testnet-schema-check','0x0000000000000000000000000000000000000001',421614,'test','infinity');
  BEGIN
    UPDATE auth_nonces SET chain_id=31337 WHERE nonce='testnet-schema-check';
    RAISE EXCEPTION 'Local chain unexpectedly accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;
ROLLBACK;
