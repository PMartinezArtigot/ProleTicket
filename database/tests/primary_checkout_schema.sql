-- Rollback-only: uses a free seat in a published v2 event with at least 3 minutes left before sale close.
BEGIN;
DO $$
DECLARE o primary_orders%ROWTYPE; dup primary_orders%ROWTYPE; q primary_fee_quotes%ROWTYPE; fixture uuid; n timestamptz:=clock_timestamp();
BEGIN
 SELECT s.id INTO fixture FROM event_seat_inventory s JOIN events e ON e.id=s.event_uuid
 JOIN ticket_deployments t ON t.manager_deployment_uuid=e.deployment_uuid
 JOIN wallet_links w ON w.address=e.organizer_wallet AND w.user_id=e.organizer_user_id
 WHERE e.contract_version=2 AND e.publication_tx_hash IS NOT NULL AND s.registration_confirmed
 AND to_timestamp((e.config->>'saleEndsAt')::double precision)>n+interval '3 minutes'
 AND NOT EXISTS(SELECT 1 FROM primary_orders p WHERE p.event_uuid=e.id AND p.seat_uuid=s.id AND p.status IN ('RESERVED','PAYMENT_AUTHORIZED'))
 ORDER BY e.created_at DESC LIMIT 1;
 IF fixture IS NULL THEN RAISE EXCEPTION 'Need a published v2 event with a free confirmed seat, registered ticket deployment and sale deadline at least 3 minutes away'; END IF;
 INSERT INTO primary_orders(customer_user_id,customer_wallet,request_key,order_hash,event_uuid,category_uuid,seat_uuid,ticket_deployment_uuid,event_id,category_id,seat_key,face_value_minor,verified_block_number,verified_block_hash,created_at,expires_at)
 SELECT e.organizer_user_id,e.organizer_wallet,gen_random_uuid(),'0x'||replace(gen_random_uuid()::text,'-','')||replace(gen_random_uuid()::text,'-',''),e.id,c.id,s.id,t.id,e.event_id,c.category_id,s.seat_key,c.face_value_minor,e.publication_block_number,e.publication_block_hash,n,n+interval '3 minutes'
 FROM event_seat_inventory s JOIN events e ON e.id=s.event_uuid JOIN ticket_categories c ON c.id=s.category_uuid JOIN ticket_deployments t ON t.manager_deployment_uuid=e.deployment_uuid WHERE s.id=fixture RETURNING * INTO o;
 BEGIN UPDATE primary_orders SET status='PAYMENT_AUTHORIZED' WHERE id=o.id; RAISE EXCEPTION 'Unauthorized transition accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO primary_fee_quotes(order_uuid,face_value_minor,gas_units,gas_price_wei,eth_eur_minor,buffer_bps,admin_minor,gas_fee_minor,estimation_mode,block_number,block_hash,created_at,expires_at)
 VALUES(o.id,o.face_value_minor,500000,1000000000,300000,2000,100,180,'BUDGET',o.verified_block_number,o.verified_block_hash,n,n+interval '2 minutes') RETURNING * INTO q;
 IF q.management_fee_minor<>280 OR q.total_minor<>o.face_value_minor+280 THEN RAISE EXCEPTION 'Fee total mismatch'; END IF;
 BEGIN UPDATE primary_fee_quotes SET gas_units=1 WHERE id=q.id; RAISE EXCEPTION 'Mutable quote accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN INSERT INTO primary_mock_payments(order_uuid,quote_uuid,authorized_at) VALUES(o.id,q.id,n+interval '2 minutes'); RAISE EXCEPTION 'Expired authorization accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO primary_mock_payments(order_uuid,quote_uuid,authorized_at) VALUES(o.id,q.id,clock_timestamp());
 BEGIN INSERT INTO primary_pending_assistance(order_uuid,assistance_mask) VALUES(o.id,128); RAISE EXCEPTION 'Invalid assistance mask accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO primary_pending_assistance(order_uuid,assistance_mask) VALUES(o.id,7);
 UPDATE primary_orders SET status='PAYMENT_AUTHORIZED' WHERE id=o.id;
 IF NOT EXISTS(SELECT 1 FROM ticket_reservations WHERE order_uuid=o.id) THEN RAISE EXCEPTION 'Authorized hold missing'; END IF;
 BEGIN UPDATE primary_orders SET status='CANCELLED',closed_at=clock_timestamp() WHERE id=o.id; RAISE EXCEPTION 'Authorized order cancelled'; EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN UPDATE primary_orders SET status='EXPIRED',closed_at=o.expires_at WHERE id=o.id; RAISE EXCEPTION 'Authorized order expired'; EXCEPTION WHEN check_violation THEN NULL; END;
 dup:=o;dup.id:=gen_random_uuid();dup.request_key:=gen_random_uuid();dup.order_hash:='0x'||replace(gen_random_uuid()::text,'-','')||replace(gen_random_uuid()::text,'-','');
 BEGIN INSERT INTO primary_orders SELECT (dup).*; RAISE EXCEPTION 'Duplicate authorized seat accepted'; EXCEPTION WHEN unique_violation THEN NULL; END;
 RAISE NOTICE 'Primary checkout schema assertions passed';
END $$;
SET CONSTRAINTS ALL IMMEDIATE;
ROLLBACK;
