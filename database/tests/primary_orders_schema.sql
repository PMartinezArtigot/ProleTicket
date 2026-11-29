-- Requires one published v2 assigned-seat category with a registered seat and imported ticket deployment.
-- Uses the organizer's linked wallet only as a rollback-only FK fixture. No tickets or payments.
BEGIN;
DO $$
DECLARE o primary_orders%ROWTYPE; dup primary_orders%ROWTYPE; seat_id uuid; deadline timestamptz;
BEGIN
 SELECT s.id,to_timestamp((e.config->>'saleEndsAt')::double precision)
 INTO seat_id,deadline
 FROM event_seat_inventory s JOIN events e ON e.id=s.event_uuid
 JOIN ticket_deployments t ON t.manager_deployment_uuid=e.deployment_uuid
 JOIN wallet_links w ON w.address=e.organizer_wallet AND w.user_id=e.organizer_user_id
 WHERE e.contract_version=2 AND e.publication_tx_hash IS NOT NULL AND s.registration_confirmed
 AND NOT EXISTS(SELECT 1 FROM primary_orders p WHERE p.event_uuid=e.id AND p.seat_uuid=s.id AND p.status IN ('RESERVED','PAYMENT_AUTHORIZED'))
 ORDER BY e.created_at DESC LIMIT 1;
 IF seat_id IS NULL THEN RAISE EXCEPTION 'Create a published v2 assigned-seat event with confirmed seats and imported ticket deployment (unused seat required)'; END IF;
 INSERT INTO primary_orders(customer_user_id,customer_wallet,request_key,order_hash,event_uuid,category_uuid,seat_uuid,ticket_deployment_uuid,event_id,category_id,seat_key,face_value_minor,verified_block_number,verified_block_hash,created_at,expires_at)
 SELECT e.organizer_user_id,e.organizer_wallet,gen_random_uuid(),'0x'||replace(gen_random_uuid()::text,'-','')||replace(gen_random_uuid()::text,'-',''),e.id,c.id,s.id,t.id,e.event_id,c.category_id,s.seat_key,c.face_value_minor,e.publication_block_number,e.publication_block_hash,LEAST(statement_timestamp(),deadline)-interval '4 minutes',LEAST(statement_timestamp(),deadline)-interval '1 minute'
 FROM event_seat_inventory s JOIN events e ON e.id=s.event_uuid JOIN ticket_categories c ON c.id=s.category_uuid JOIN ticket_deployments t ON t.manager_deployment_uuid=e.deployment_uuid WHERE s.id=seat_id RETURNING * INTO o;
 IF EXISTS(SELECT 1 FROM ticket_reservations WHERE order_uuid=o.id) THEN RAISE EXCEPTION 'Expired hold still visible'; END IF;
 dup:=o;dup.id:=gen_random_uuid();dup.request_key:=gen_random_uuid();dup.order_hash:='0x'||replace(gen_random_uuid()::text,'-','')||replace(gen_random_uuid()::text,'-','');
 BEGIN
   INSERT INTO primary_orders SELECT (dup).*;
   RAISE EXCEPTION 'Duplicate reserved seat accepted';
 EXCEPTION WHEN unique_violation THEN NULL;
 END;
 BEGIN
   UPDATE primary_orders SET face_value_minor=face_value_minor+1 WHERE id=o.id;
   RAISE EXCEPTION 'Price mutation accepted';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
   DELETE FROM primary_orders WHERE id=o.id;
   RAISE EXCEPTION 'Deletion accepted';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 UPDATE primary_orders SET status='EXPIRED',closed_at=clock_timestamp() WHERE id=o.id;
 INSERT INTO primary_orders SELECT (dup).*;
 BEGIN
   UPDATE primary_orders SET status='RESERVED',closed_at=NULL WHERE id=o.id;
   RAISE EXCEPTION 'Expired order reopened';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
   UPDATE primary_orders SET status='EXPIRED',closed_at=clock_timestamp() WHERE id=dup.id;
   dup.id:=gen_random_uuid();dup.order_hash:='0x'||replace(gen_random_uuid()::text,'-','')||replace(gen_random_uuid()::text,'-','');
   INSERT INTO primary_orders SELECT (dup).*;
   RAISE EXCEPTION 'Duplicate request key accepted';
 EXCEPTION WHEN unique_violation THEN NULL;
 END;
 BEGIN
   dup.request_key:=gen_random_uuid();dup.face_value_minor:=dup.face_value_minor+1;
   INSERT INTO primary_orders SELECT (dup).*;
   RAISE EXCEPTION 'Incorrect category price accepted';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 RAISE NOTICE 'Primary order schema assertions passed';
END $$;
ROLLBACK;
