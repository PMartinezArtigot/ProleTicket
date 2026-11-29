-- Run after migration 006. All fixture writes roll back; no blockchain writes.
BEGIN;
DO $$
DECLARE
    uid UUID;
    eid UUID;
    second_id UUID;
    g TEXT := '0x' || repeat('a',64);
    d TEXT := '0x' || repeat('b',64);
    h TEXT := '0x' || repeat('c',64);
    bh TEXT := '0x' || repeat('d',64);
    wallet TEXT := '0x' || repeat('1',40);
    contract TEXT := '0x' || repeat('2',40);
BEGIN
    INSERT INTO users DEFAULT VALUES RETURNING id INTO uid;
    INSERT INTO events(organizer_user_id,organizer_wallet,variant,chain_id,contract_address,genesis_block_hash, deployment_block_hash,title,venue,config,creation_data)
    VALUES(uid,wallet,'ERC721',31337,contract,g,d,'Schema fixture','Test venue','{}','0x1234') RETURNING id INTO eid;
    INSERT INTO events(organizer_user_id,organizer_wallet,variant,chain_id,contract_address,genesis_block_hash, deployment_block_hash,title,venue,config,creation_data)
    VALUES(uid,wallet,'ERC721',31337,contract,g,d,'Second fixture','Test venue','{}','0x1234') RETURNING id INTO second_id;
    BEGIN
        UPDATE events SET event_id=1 WHERE id=eid;
        RAISE EXCEPTION 'Incomplete creation evidence was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
        UPDATE events SET publication_tx_hash=h,publication_block_number=6,publication_block_hash=bh WHERE id=eid;
        RAISE EXCEPTION 'Publication without creation was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    UPDATE events SET event_id=1,creation_tx_hash=h,creation_block_number=5,creation_block_hash=bh WHERE id=eid;
    BEGIN
        UPDATE events SET event_id=1,creation_tx_hash='0x'||repeat('e',64),creation_block_number=5,creation_block_hash=bh WHERE id=second_id;
        RAISE EXCEPTION 'Duplicate on-chain event identity accepted';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    BEGIN
        UPDATE events SET event_id=2,creation_tx_hash=h,creation_block_number=5,creation_block_hash=bh WHERE id=second_id;
        RAISE EXCEPTION 'Reused creation receipt accepted';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    INSERT INTO event_transaction_attempts(event_uuid,action,tx_hash) VALUES(eid,'CREATE',h);
    INSERT INTO event_transaction_attempts(event_uuid,action,tx_hash) VALUES(eid,'CREATE',h) ON CONFLICT DO NOTHING;
    IF (SELECT count(*) FROM event_transaction_attempts WHERE event_uuid=eid) <> 1 THEN
        RAISE EXCEPTION 'Duplicate attempt';
    END IF;
    -- A new chain incarnation can reuse local identifiers without conflating events.
    UPDATE events SET genesis_block_hash='0x'||repeat('f',64),event_id=1,creation_tx_hash=h,creation_block_number=5,creation_block_hash=bh WHERE id=second_id;
    RAISE NOTICE 'Event schema assertions passed';
END $$;
ROLLBACK;
