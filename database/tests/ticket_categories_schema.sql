-- Run after 007. All rows and the test helper are rolled back.
BEGIN;
CREATE FUNCTION pg_temp.expect_state(statement TEXT, expected TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
    BEGIN
        EXECUTE statement;
    EXCEPTION WHEN OTHERS THEN
        IF SQLSTATE=expected THEN RETURN; END IF;
        RAISE;
    END;
    RAISE EXCEPTION 'Expected SQLSTATE %, but statement succeeded: %',expected,statement;
END $$;
DO $$
DECLARE
    uid UUID; legacy UUID; eid UUID; eid2 UUID; dep UUID; dep2 UUID; group_id UUID:=gen_random_uuid();
    ga UUID; vip UUID; other_cat UUID; other_batch UUID; section UUID; other_section UUID; batch UUID; spare UUID;
    h1 TEXT:='0x'||repeat('1',64); h2 TEXT:='0x'||repeat('2',64); h3 TEXT:='0x'||repeat('3',64);
    h4 TEXT:='0x'||repeat('4',64); h5 TEXT:='0x'||repeat('5',64); h6 TEXT:='0x'||repeat('6',64);
    h7 TEXT:='0x'||repeat('7',64); h8 TEXT:='0x'||repeat('8',64); h9 TEXT:='0x'||repeat('9',64);
    ha TEXT:='0x'||repeat('a',64); hb TEXT:='0x'||repeat('b',64); hc TEXT:='0x'||repeat('c',64);
    addr TEXT:='0x'||repeat('1',40); addr2 TEXT:='0x'||repeat('2',40); wallet TEXT:='0x'||repeat('3',40);
    cfg JSONB:='{"maxSupply":"5","saleStartsAt":"1800000000","saleEndsAt":"1800001000","resaleEndsAt":"1800002000","admissionStartsAt":"1800002000","admissionEndsAt":"1800003000"}';
BEGIN
    INSERT INTO users DEFAULT VALUES RETURNING id INTO uid;
    INSERT INTO events(organizer_user_id,organizer_wallet,variant,chain_id,contract_address,genesis_block_hash,deployment_block_hash,title,venue,config,creation_data)
    VALUES(uid,wallet,'ERC721',31337,addr,h1,h2,'Legacy fixture','Venue','{}','0x1234') RETURNING id INTO legacy;
    IF NOT EXISTS (SELECT 1 FROM events WHERE id=legacy AND contract_version=1 AND deployment_uuid IS NULL) THEN RAISE EXCEPTION 'Legacy default invalid'; END IF;
    INSERT INTO blockchain_deployments(deployment_id,contract_version,variant,chain_id,contract_address,genesis_block_hash,deployment_block_hash,deployment_block_number,deployment_tx_hash,runtime_bytecode_hash,administrator)
    VALUES(group_id,2,'ERC721',31337,addr,h1,h3,1,h4,h5,wallet) RETURNING id INTO dep;
    INSERT INTO blockchain_deployments(deployment_id,contract_version,variant,chain_id,contract_address,genesis_block_hash,deployment_block_hash,deployment_block_number,deployment_tx_hash,runtime_bytecode_hash,administrator)
    VALUES(group_id,2,'ERC1155',31337,addr2,h1,h3,1,h6,h5,wallet) RETURNING id INTO dep2;
    PERFORM pg_temp.expect_state(format('INSERT INTO events(organizer_user_id,organizer_wallet,variant,chain_id,contract_address,genesis_block_hash,deployment_block_hash,title,venue,config,creation_data,contract_version) VALUES(%L,%L,%L,31337,%L,%L,%L,%L,%L,%L,%L,2)',uid,wallet,'ERC721',addr,h1,h3,'Missing deployment','Venue',cfg,'0x1234'),'23514');
    PERFORM pg_temp.expect_state(format('INSERT INTO events(organizer_user_id,organizer_wallet,variant,chain_id,contract_address,genesis_block_hash,deployment_block_hash,title,venue,config,creation_data,contract_version,deployment_uuid) VALUES(%L,%L,%L,31337,%L,%L,%L,%L,%L,%L,%L,2,%L)',uid,wallet,'ERC721',addr,h1,h3,'Wrong deployment','Venue',cfg,'0x1234',dep2),'23503');
    IF valid_event_v2_config(cfg - 'maxSupply') OR valid_event_v2_config(cfg || '{"faceValueMinor":"1"}') OR valid_event_v2_config(cfg || '{"saleStartsAt":5}') OR valid_event_v2_config(cfg || '{"saleEndsAt":"1"}') OR NOT valid_event_v2_config(cfg) THEN RAISE EXCEPTION 'Invalid v2 config validation'; END IF;
    INSERT INTO events(organizer_user_id,organizer_wallet,variant,chain_id,contract_address,genesis_block_hash,deployment_block_hash,title,venue,config,creation_data,contract_version,deployment_uuid)
    VALUES(uid,wallet,'ERC721',31337,addr,h1,h3,'V2 fixture','Venue',cfg,'0x1234',2,dep) RETURNING id INTO eid;
    PERFORM pg_temp.expect_state(format('UPDATE events SET config=%L WHERE id=%L',cfg || '{"maxSupply":"6"}',eid),'23514');
    PERFORM pg_temp.expect_state(format('INSERT INTO ticket_categories(event_uuid,name,max_supply,face_value_minor,max_resale_price_minor,assigned_seating) VALUES(%L,%L,1,100,100,false)',eid,'Premature'),'23514');
    UPDATE events SET event_id=1,creation_tx_hash=h7,creation_block_number=2,creation_block_hash=h8 WHERE id=eid;
    INSERT INTO events(organizer_user_id,organizer_wallet,variant,chain_id,contract_address,genesis_block_hash,deployment_block_hash,title,venue,config,creation_data,contract_version,deployment_uuid)
    VALUES(uid,wallet,'ERC1155',31337,addr2,h1,h3,'V2 other variant','Venue',cfg,'0x1234',2,dep2) RETURNING id INTO eid2;
    UPDATE events SET event_id=1,creation_tx_hash=h9,creation_block_number=2,creation_block_hash=h8 WHERE id=eid2;
    PERFORM pg_temp.expect_state(format('UPDATE events SET publication_tx_hash=%L,publication_block_number=9,publication_block_hash=%L WHERE id=%L',ha,hb,eid),'23514');
    PERFORM pg_temp.expect_state(format('INSERT INTO ticket_categories(event_uuid,name,max_supply,face_value_minor,max_resale_price_minor,assigned_seating) VALUES(%L,%L,1,100,100,false)',legacy,'Legacy category'),'23514');
    PERFORM pg_temp.expect_state(format('INSERT INTO ticket_categories(event_uuid,name,max_supply,face_value_minor,max_resale_price_minor,assigned_seating) VALUES(%L,%L,1,100,101,false)',eid,'Overpriced'),'23514');
    PERFORM pg_temp.expect_state(format('INSERT INTO ticket_categories(event_uuid,name,max_supply,face_value_minor,max_resale_price_minor,assigned_seating,benefits_mask) VALUES(%L,%L,1,100,100,false,64)',eid,'Unknown benefit'),'23514');
    INSERT INTO ticket_categories(event_uuid,name,max_supply,face_value_minor,max_resale_price_minor,assigned_seating)
    VALUES(eid,'General admission',3,4000,0,false) RETURNING id INTO ga;
    INSERT INTO ticket_categories(event_uuid,name,max_supply,face_value_minor,max_resale_price_minor,assigned_seating,benefits_mask)
    VALUES(eid,'VIP',2,15000,14000,true,7) RETURNING id INTO vip;
    PERFORM pg_temp.expect_state(format('INSERT INTO ticket_categories(event_uuid,name,max_supply,face_value_minor,max_resale_price_minor,assigned_seating) VALUES(%L,%L,1,100,100,false)',eid,'Overcapacity'),'23514');
    PERFORM pg_temp.expect_state(format('UPDATE ticket_categories SET category_id=1 WHERE id=%L',ga),'23514');
    PERFORM pg_temp.expect_state(format('INSERT INTO category_transaction_attempts(category_uuid,tx_hash,status) VALUES(%L,%L,%L)',ga,h2,'CONFIRMED'),'23514');
    INSERT INTO category_transaction_attempts(category_uuid,tx_hash) VALUES(ga,h2);
    UPDATE ticket_categories SET category_id=1,creation_tx_hash=h2,creation_block_number=3,creation_block_hash=h8 WHERE id=ga;
    UPDATE category_transaction_attempts SET status='CONFIRMED',checked_at=clock_timestamp() WHERE category_uuid=ga AND tx_hash=h2;
    PERFORM pg_temp.expect_state(format('UPDATE ticket_categories SET category_id=1,creation_tx_hash=%L,creation_block_number=4,creation_block_hash=%L WHERE id=%L',h3,h8,vip),'23505');
    UPDATE ticket_categories SET category_id=2,creation_tx_hash=h3,creation_block_number=4,creation_block_hash=h8 WHERE id=vip;
    PERFORM pg_temp.expect_state(format('UPDATE ticket_categories SET face_value_minor=16000 WHERE id=%L',vip),'23514');
    INSERT INTO category_benefits(category_uuid,benefits_mask,benefit_bit,description) VALUES(vip,7,2,'VIP lounge');
    PERFORM pg_temp.expect_state(format('INSERT INTO category_benefits(category_uuid,benefits_mask,benefit_bit) VALUES(%L,7,8)',vip),'23514');
    INSERT INTO event_sections(event_uuid,code,name) VALUES(eid,'NORTH','North stand') RETURNING id INTO section;
    INSERT INTO event_sections(event_uuid,code,name) VALUES(eid2,'NORTH','North stand') RETURNING id INTO other_section;
    PERFORM pg_temp.expect_state(format('INSERT INTO seat_registration_batches(event_uuid,category_uuid) VALUES(%L,%L)',eid,ga),'23514');
    INSERT INTO seat_registration_batches(event_uuid,category_uuid) VALUES(eid,vip) RETURNING id INTO batch;
    PERFORM pg_temp.expect_state(format('UPDATE seat_registration_batches SET sealed_at=clock_timestamp() WHERE id=%L',batch),'23514');
    PERFORM pg_temp.expect_state(format('INSERT INTO seat_registration_attempts(batch_uuid,tx_hash) VALUES(%L,%L)',batch,h6),'23514');
    PERFORM pg_temp.expect_state(format('INSERT INTO event_seats(event_uuid,category_uuid,section_uuid,row_label,seat_label,seat_key,batch_uuid,batch_position) VALUES(%L,%L,%L,%L,%L,%L,%L,1)',eid,vip,other_section,'A','1',h4,batch),'23503');
    INSERT INTO event_seats(event_uuid,category_uuid,section_uuid,row_label,seat_label,seat_key,batch_uuid,batch_position,wheelchair_accessible)
    VALUES(eid,vip,section,'A','1',h4,batch,1,true);
    PERFORM pg_temp.expect_state(format('INSERT INTO event_seats(event_uuid,category_uuid,section_uuid,row_label,seat_label,seat_key,batch_uuid,batch_position) VALUES(%L,%L,%L,%L,%L,%L,%L,2)',eid,vip,section,'A','1',h5,batch),'23505');
    PERFORM pg_temp.expect_state(format('INSERT INTO event_seats(event_uuid,category_uuid,section_uuid,row_label,seat_label,seat_key,batch_uuid,batch_position) VALUES(%L,%L,%L,%L,%L,%L,%L,2)',eid,vip,section,'A','2',h4,batch),'23505');
    PERFORM pg_temp.expect_state(format('INSERT INTO event_seats(event_uuid,category_uuid,section_uuid,row_label,seat_label,seat_key,batch_uuid,batch_position) VALUES(%L,%L,%L,%L,%L,%L,%L,101)',eid,vip,section,'A','2',h5,batch),'23514');
    INSERT INTO event_seats(event_uuid,category_uuid,section_uuid,row_label,seat_label,seat_key,batch_uuid,batch_position,companion_seat)
    VALUES(eid,vip,section,'A','2',h5,batch,2,true);
    INSERT INTO seat_registration_batches(event_uuid,category_uuid) VALUES(eid,vip) RETURNING id INTO spare;
    PERFORM pg_temp.expect_state(format('INSERT INTO event_seats(event_uuid,category_uuid,section_uuid,row_label,seat_label,seat_key,batch_uuid,batch_position) VALUES(%L,%L,%L,%L,%L,%L,%L,1)',eid,vip,section,'A','3',hc,spare),'23514');
    IF NOT EXISTS (SELECT 1 FROM ticket_category_inventory WHERE id=vip AND configured_seats=2 AND confirmed_seats=0) THEN RAISE EXCEPTION 'Pending inventory view incorrect'; END IF;
    UPDATE seat_registration_batches SET sealed_at=clock_timestamp() WHERE id=batch;
    PERFORM pg_temp.expect_state(format('UPDATE seat_registration_batches SET sealed_at=NULL WHERE id=%L',batch),'23514');
    INSERT INTO seat_registration_attempts(batch_uuid,tx_hash) VALUES(batch,h6);
    PERFORM pg_temp.expect_state(format('UPDATE events SET publication_tx_hash=%L,publication_block_number=9,publication_block_hash=%L WHERE id=%L',ha,hb,eid),'23514');
    UPDATE seat_registration_batches SET registration_tx_hash=h6,registration_block_number=5,registration_block_hash=h8 WHERE id=batch;
    UPDATE seat_registration_attempts SET status='CONFIRMED',checked_at=clock_timestamp() WHERE batch_uuid=batch AND tx_hash=h6;
    IF NOT EXISTS (SELECT 1 FROM ticket_category_inventory WHERE id=vip AND configured_seats=2 AND confirmed_seats=2) THEN RAISE EXCEPTION 'Confirmed inventory view incorrect'; END IF;
    UPDATE events SET publication_tx_hash=ha,publication_block_number=9,publication_block_hash=hb WHERE id=eid;
    PERFORM pg_temp.expect_state(format('INSERT INTO event_sections(event_uuid,code,name) VALUES(%L,%L,%L)',eid,'SOUTH','South stand'),'23514');
    PERFORM pg_temp.expect_state(format('UPDATE events SET publication_tx_hash=NULL,publication_block_number=NULL,publication_block_hash=NULL WHERE id=%L',eid),'23514');
    PERFORM pg_temp.expect_state(format('DELETE FROM event_seats WHERE batch_uuid=%L',batch),'23514');
    -- A seat key may be reused in a different isolated event/variant.
    INSERT INTO ticket_categories(event_uuid,name,max_supply,face_value_minor,max_resale_price_minor,assigned_seating)
    VALUES(eid2,'Reserved',1,4000,4000,true) RETURNING id INTO other_cat;
    UPDATE ticket_categories SET category_id=1,creation_tx_hash=hc,creation_block_number=3,creation_block_hash=h8 WHERE id=other_cat;
    INSERT INTO seat_registration_batches(event_uuid,category_uuid) VALUES(eid2,other_cat) RETURNING id INTO other_batch;
    INSERT INTO event_seats(event_uuid,category_uuid,section_uuid,row_label,seat_label,seat_key,batch_uuid,batch_position)
    VALUES(eid2,other_cat,other_section,'A','1',h4,other_batch,1);
    IF NOT EXISTS (SELECT 1 FROM event_seat_inventory WHERE event_uuid=eid AND seat_key=h4 AND registration_confirmed AND wheelchair_accessible) THEN
        RAISE EXCEPTION 'Confirmed seat view incorrect';
    END IF;
    RAISE NOTICE 'Ticket category and seating schema assertions passed';
END $$;
ROLLBACK;
