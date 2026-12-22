-- Run after --sync. All test writes are rolled back.
BEGIN;
DO $$
DECLARE
    original admission_controllers%ROWTYPE;
    probe admission_controllers%ROWTYPE;
BEGIN
    SELECT a.* INTO original FROM admission_controllers a
      WHERE (SELECT count(*) FROM admission_controllers b WHERE b.deployment_id=a.deployment_id)=2
      ORDER BY a.created_at DESC LIMIT 1;
    IF NOT FOUND THEN RAISE EXCEPTION 'Register both admission controllers first'; END IF;
    IF EXISTS (
      SELECT 1 FROM admission_controllers a
      LEFT JOIN ticket_deployments t ON t.id=a.ticket_deployment_uuid
      WHERE t.id IS NULL OR a.ticket_deployment_id<>t.deployment_id OR a.variant<>t.variant
        OR a.chain_id<>t.chain_id OR a.genesis_block_hash<>t.genesis_block_hash
        OR a.ticket_address<>t.contract_address OR a.administrator<>t.administrator
        OR a.deployment_block_number<=t.deployment_block_number
    ) THEN RAISE EXCEPTION 'Broken controller parent evidence'; END IF;

    BEGIN
      UPDATE admission_controllers SET runtime_bytecode_hash=runtime_bytecode_hash WHERE id=original.id;
      RAISE EXCEPTION 'Unexpected identity update';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
      DELETE FROM admission_controllers WHERE id=original.id;
      RAISE EXCEPTION 'Unexpected identity deletion';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
      TRUNCATE admission_controllers;
      RAISE EXCEPTION 'Unexpected registry truncate';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    probe := original;
    probe.id := gen_random_uuid();
    probe.deployment_id := gen_random_uuid();
    probe.contract_address := '0x'||substr(replace(gen_random_uuid()::text,'-','')||'12345678',1,40);
    probe.deployment_key := '0x'||replace(gen_random_uuid()::text,'-','')||replace(gen_random_uuid()::text,'-','');
    probe.deployment_tx_hash := '0x'||replace(gen_random_uuid()::text,'-','')||replace(gen_random_uuid()::text,'-','');
    BEGIN
      INSERT INTO admission_controllers SELECT (probe).*;
      RAISE EXCEPTION 'Unexpected duplicate ticket mapping';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    probe.ticket_deployment_uuid := gen_random_uuid();
    BEGIN
      INSERT INTO admission_controllers SELECT (probe).*;
      RAISE EXCEPTION 'Unexpected unknown ticket mapping';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
    probe.controller_version := 2;
    BEGIN
      INSERT INTO admission_controllers SELECT (probe).*;
      RAISE EXCEPTION 'Unexpected controller version';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    RAISE NOTICE 'Admission registry: parent evidence, immutable rows, duplicate mapping, missing parent and version guards passed';
END $$;
ROLLBACK;
