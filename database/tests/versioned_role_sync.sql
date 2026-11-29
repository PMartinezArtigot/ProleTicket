-- Run after migration 008. Stop workers first. No on-chain transactions.
-- All fixtures, including registry rows and job/attempt records, roll back.
BEGIN;
CREATE FUNCTION pg_temp.sync_expect_state(statement TEXT, expected TEXT)
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
    BEGIN
        EXECUTE statement;
    EXCEPTION WHEN OTHERS THEN
        IF SQLSTATE = expected THEN RETURN; END IF;
        RAISE;
    END;
    RAISE EXCEPTION 'Expected SQLSTATE %, statement succeeded: %', expected, statement;
END $$;

DO $$
DECLARE
    uid UUID; wallet TEXT := '0x' || replace(gen_random_uuid()::text,'-','') || '12345678';
    unlinked TEXT := '0x' || replace(gen_random_uuid()::text,'-','') || '87654321';
    group1 UUID := gen_random_uuid(); group2 UUID := gen_random_uuid();
    dep UUID; dep1 UUID; dep2 UUID; dep3 UUID; dep4 UUID; dep5 UUID;
    v SMALLINT; variant_name TEXT; old_version BIGINT; legacy_version BIGINT;
    attempt BIGINT; changed BIGINT; job_count BIGINT;
    h TEXT := '0x' || replace(gen_random_uuid()::text,'-','') || repeat('a',32);
    tx TEXT := '0x' || replace(gen_random_uuid()::text,'-','') || repeat('b',32);
    fixture_addr TEXT; fixture_tx TEXT;
BEGIN
    -- Include a registered wallet and one only known from the original queue.
    INSERT INTO users DEFAULT VALUES RETURNING id INTO uid;
    INSERT INTO wallet_links(address,user_id) VALUES(wallet,uid);
    INSERT INTO user_roles(user_id,role_name) VALUES(uid,'CUSTOMER');
    PERFORM enqueue_organizer_wallet(unlinked);
    -- Four independent fixture deployments: 2 versions x 2 variants.
    FOR v IN 1..2 LOOP
        FOREACH variant_name IN ARRAY ARRAY['ERC721','ERC1155'] LOOP
            fixture_addr := '0x' || replace(gen_random_uuid()::text,'-','') || '12345678';
            fixture_tx := '0x' || replace(gen_random_uuid()::text,'-','') || repeat('c',32);
            INSERT INTO blockchain_deployments(deployment_id,contract_version,variant,chain_id,
                contract_address,genesis_block_hash,deployment_block_hash,deployment_block_number,
                deployment_tx_hash,runtime_bytecode_hash,administrator)
            VALUES(CASE WHEN v=1 THEN group1 ELSE group2 END,v,variant_name,31337,
                fixture_addr,h,h,1,fixture_tx,h,wallet) RETURNING id INTO dep;
            IF v=1 AND variant_name='ERC721' THEN dep1:=dep;
            ELSIF v=1 THEN dep2:=dep;
            ELSIF variant_name='ERC721' THEN dep3:=dep;
            ELSE dep4:=dep; END IF;
        END LOOP;
    END LOOP;
    IF (SELECT count(*) FROM versioned_organizer_role_sync_desired
        WHERE wallet_address=wallet AND deployment_uuid IN(dep1,dep2,dep3,dep4)
          AND NOT desired_authorized AND status='PENDING' AND observed_authorized IS NULL) <> 4 THEN
        RAISE EXCEPTION 'Four independent unobserved jobs were not seeded';
    END IF;
    IF (SELECT count(*) FROM versioned_organizer_role_sync_desired
        WHERE wallet_address=unlinked AND deployment_uuid IN(dep1,dep2,dep3,dep4)
          AND NOT desired_authorized) <> 4 THEN RAISE EXCEPTION 'Legacy unlinked wallet omitted'; END IF;
    SELECT count(*) INTO job_count FROM blockchain_deployments;
    IF (SELECT count(*) FROM versioned_organizer_role_sync WHERE wallet_address=wallet) <> job_count THEN
        RAISE EXCEPTION 'Wallet/deployment inventory incomplete'; END IF;
    -- Seeding twice must not bump versions or overwrite evidence.
    IF seed_versioned_organizer_jobs(dep1) <> 0 THEN RAISE EXCEPTION 'Seeding not idempotent'; END IF;
    SELECT version INTO old_version FROM versioned_organizer_role_sync WHERE wallet_address=wallet AND deployment_uuid=dep1;
    SELECT version INTO legacy_version FROM organizer_role_sync WHERE wallet_address=wallet AND variant='ERC721';
    INSERT INTO user_roles(user_id,role_name) VALUES(uid,'ADMINISTRATOR');
    IF (SELECT version FROM versioned_organizer_role_sync WHERE wallet_address=wallet AND deployment_uuid=dep1) <> old_version
       OR (SELECT version FROM organizer_role_sync WHERE wallet_address=wallet AND variant='ERC721') <> legacy_version THEN
        RAISE EXCEPTION 'Unrelated role unexpectedly enqueued'; END IF;
    INSERT INTO user_roles(user_id,role_name) VALUES(uid,'ORGANIZER');
    IF (SELECT count(*) FROM versioned_organizer_role_sync_desired WHERE wallet_address=wallet
        AND deployment_uuid IN(dep1,dep2,dep3,dep4) AND desired_authorized AND status='PENDING') <> 4
       OR (SELECT version FROM organizer_role_sync WHERE wallet_address=wallet AND variant='ERC721') <= legacy_version THEN
        RAISE EXCEPTION 'Grant not reflected in both queues'; END IF;
    -- One confirmed observation does not mark the other deployments synced.
    UPDATE versioned_organizer_role_sync SET status='SYNCED', observed_authorized=true,
        observed_block_number=2, observed_block_hash=h, checked_at=clock_timestamp()
        WHERE wallet_address=wallet AND deployment_uuid=dep1;
    IF (SELECT count(*) FROM versioned_organizer_role_sync WHERE wallet_address=wallet
        AND deployment_uuid IN(dep1,dep2,dep3,dep4) AND status='SYNCED') <> 1 THEN
        RAISE EXCEPTION 'Deployment states are not independent'; END IF;
    -- Attempt lifecycle with complete receipt evidence.
    INSERT INTO versioned_organizer_role_sync_attempts(wallet_address,deployment_uuid,job_version,desired_authorized)
    SELECT wallet,dep1,version,true FROM versioned_organizer_role_sync WHERE wallet_address=wallet AND deployment_uuid=dep1
    RETURNING id INTO attempt;
    PERFORM pg_temp.sync_expect_state(format('UPDATE versioned_organizer_role_sync_attempts SET status=%L WHERE id=%L','SUBMITTED',attempt),'23514');
    UPDATE versioned_organizer_role_sync_attempts SET status='SUBMITTED',transaction_hash=tx WHERE id=attempt;
    PERFORM pg_temp.sync_expect_state(format('UPDATE versioned_organizer_role_sync_attempts SET status=%L,finished_at=clock_timestamp() WHERE id=%L','CONFIRMED',attempt),'23514');
    UPDATE versioned_organizer_role_sync_attempts SET status='CONFIRMED',receipt_block_number=2,
        receipt_block_hash=h,finished_at=clock_timestamp() WHERE id=attempt;
    -- Unknown outcome can exist without a transaction hash; never imply failure.
    INSERT INTO versioned_organizer_role_sync_attempts(wallet_address,deployment_uuid,job_version,desired_authorized,status,finished_at,error)
    VALUES(wallet,dep2,1,true,'UNKNOWN',clock_timestamp(),'RPC response lost');
    PERFORM pg_temp.sync_expect_state(format('INSERT INTO versioned_organizer_role_sync_attempts(wallet_address,deployment_uuid,job_version,desired_authorized,status,transaction_hash) VALUES(%L,%L,1,true,%L,%L)',wallet,dep1,'SUBMITTED',tx),'23505');
    -- Bad observation, unknown deployment, invalid wallet and duplicate job.
    PERFORM pg_temp.sync_expect_state(format('UPDATE versioned_organizer_role_sync SET status=%L WHERE wallet_address=%L AND deployment_uuid=%L','SYNCED',wallet,dep2),'23514');
    PERFORM pg_temp.sync_expect_state(format('INSERT INTO versioned_organizer_role_sync(wallet_address,deployment_uuid) VALUES(%L,%L)',wallet,gen_random_uuid()),'23503');
    PERFORM pg_temp.sync_expect_state(format('INSERT INTO versioned_organizer_role_sync(wallet_address,deployment_uuid) VALUES(%L,%L)','bad-wallet',dep1),'23514');
    PERFORM pg_temp.sync_expect_state(format('INSERT INTO versioned_organizer_role_sync(wallet_address,deployment_uuid) VALUES(%L,%L)',wallet,dep1),'23505');
    PERFORM pg_temp.sync_expect_state(format('UPDATE blockchain_deployments SET deployment_block_number=99 WHERE id=%L',dep1),'23514');
    SELECT version INTO old_version FROM versioned_organizer_role_sync WHERE wallet_address=wallet AND deployment_uuid=dep1;
    UPDATE users SET status='SUSPENDED' WHERE id=uid;
    IF (SELECT count(*) FROM versioned_organizer_role_sync_desired WHERE wallet_address=wallet
        AND deployment_uuid IN(dep1,dep2,dep3,dep4) AND NOT desired_authorized AND status='PENDING') <> 4 THEN
        RAISE EXCEPTION 'Suspension did not queue revocation for all four'; END IF;
    -- A stale worker version cannot overwrite a more recent decision.
    UPDATE versioned_organizer_role_sync SET status='SYNCED' WHERE wallet_address=wallet AND deployment_uuid=dep1 AND version=old_version;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed <> 0 THEN RAISE EXCEPTION 'Stale compare-and-set succeeded'; END IF;
    UPDATE users SET status='ACTIVE' WHERE id=uid;
    IF (SELECT count(*) FROM versioned_organizer_role_sync_desired WHERE wallet_address=wallet
        AND deployment_uuid IN(dep1,dep2,dep3,dep4) AND desired_authorized) <> 4 THEN
        RAISE EXCEPTION 'Reactivation failed'; END IF;
    SELECT version INTO old_version FROM versioned_organizer_role_sync WHERE wallet_address=wallet AND deployment_uuid=dep1;
    SELECT version INTO legacy_version FROM organizer_role_sync WHERE wallet_address=wallet AND variant='ERC721';
    BEGIN
        DELETE FROM user_roles WHERE user_id=uid AND role_name='ORGANIZER';
        RAISE EXCEPTION USING ERRCODE='P1234',MESSAGE='Intentional subtransaction rollback';
    EXCEPTION WHEN SQLSTATE 'P1234' THEN NULL;
    END;
    IF (SELECT version FROM versioned_organizer_role_sync WHERE wallet_address=wallet AND deployment_uuid=dep1) <> old_version
       OR (SELECT version FROM organizer_role_sync WHERE wallet_address=wallet AND variant='ERC721') <> legacy_version
       OR NOT EXISTS(SELECT 1 FROM user_roles WHERE user_id=uid AND role_name='ORGANIZER') THEN
        RAISE EXCEPTION 'Role and both queues did not roll back together'; END IF;
    DELETE FROM user_roles WHERE user_id=uid AND role_name='ORGANIZER';
    IF EXISTS(SELECT 1 FROM versioned_organizer_role_sync_desired WHERE wallet_address=wallet AND desired_authorized) THEN
        RAISE EXCEPTION 'Revocation failed'; END IF;
    INSERT INTO user_roles(user_id,role_name) VALUES(uid,'ORGANIZER');
    DELETE FROM wallet_links WHERE address=wallet;
    IF (SELECT count(*) FROM versioned_organizer_role_sync_desired WHERE wallet_address=wallet
        AND deployment_uuid IN(dep1,dep2,dep3,dep4) AND NOT desired_authorized) <> 4 THEN
        RAISE EXCEPTION 'Unlinked wallet jobs lost'; END IF;
    -- A later deployment generation (same version/variant) creates a new job,
    -- not a rewrite of the old one; history stays linked to dep1.
    INSERT INTO blockchain_deployments(deployment_id,contract_version,variant,chain_id,
        contract_address,genesis_block_hash,deployment_block_hash,deployment_block_number,
        deployment_tx_hash,runtime_bytecode_hash,administrator)
    VALUES(gen_random_uuid(),1,'ERC721',31337,
        '0x'||replace(gen_random_uuid()::text,'-','')||'12345678',h,h,1,
        '0x'||replace(gen_random_uuid()::text,'-','')||repeat('d',32),h,wallet)
    RETURNING id INTO dep5;
    IF NOT EXISTS(SELECT 1 FROM versioned_organizer_role_sync_desired WHERE wallet_address=wallet AND deployment_uuid=dep5
        AND status='PENDING' AND NOT desired_authorized AND observed_authorized IS NULL)
       OR NOT EXISTS(SELECT 1 FROM versioned_organizer_role_sync_attempts WHERE id=attempt AND deployment_uuid=dep1 AND status='CONFIRMED' AND transaction_hash=tx) THEN
        RAISE EXCEPTION 'Deployment generation isolation failed'; END IF;
    -- Repair a missing pair without touching existing versions or history.
    DELETE FROM versioned_organizer_role_sync WHERE wallet_address=wallet AND deployment_uuid=dep5;
    IF seed_versioned_organizer_jobs(dep5) <> 1 THEN
        RAISE EXCEPTION 'Inventory repair failed'; END IF;
    IF seed_versioned_organizer_jobs(dep5) <> 0 THEN
        RAISE EXCEPTION 'Inventory repair is not idempotent'; END IF;
    -- Relinking a wallet restores its current desired permission.
    INSERT INTO wallet_links(address,user_id) VALUES(wallet,uid);
    IF (SELECT count(*) FROM versioned_organizer_role_sync_desired WHERE wallet_address=wallet AND desired_authorized)
       <> (SELECT count(*) FROM blockchain_deployments) THEN RAISE EXCEPTION 'Wallet relink failed'; END IF;
    -- A completely new wallet also gets one job per registered deployment.
    INSERT INTO users DEFAULT VALUES RETURNING id INTO uid;
    wallet := '0x' || replace(gen_random_uuid()::text,'-','') || 'abcdef01';
    INSERT INTO wallet_links(address,user_id) VALUES(wallet,uid);
    IF (SELECT count(*) FROM versioned_organizer_role_sync_desired WHERE wallet_address=wallet
        AND status='PENDING' AND NOT desired_authorized) <> (SELECT count(*) FROM blockchain_deployments) THEN
        RAISE EXCEPTION 'New wallet not enqueued for all deployments'; END IF;
    RAISE NOTICE 'Versioned role synchronization assertions passed';
END $$;
ROLLBACK;
