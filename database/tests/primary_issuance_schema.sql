-- Synthetic SQL evidence only. Stop the worker first. All rows roll back; no RPC calls.
BEGIN;
DO $$
DECLARE fixture uuid; o primary_orders%ROWTYPE; q primary_fee_quotes%ROWTYPE; d uuid; n timestamptz; outcome text; testnonce bigint;
BEGIN
 SELECT s.id INTO fixture FROM event_seat_inventory s JOIN events e ON e.id=s.event_uuid
 JOIN ticket_deployments t ON t.manager_deployment_uuid=e.deployment_uuid
 JOIN wallet_links w ON w.address=e.organizer_wallet AND w.user_id=e.organizer_user_id
 WHERE e.contract_version=2 AND e.publication_tx_hash IS NOT NULL AND s.registration_confirmed
 AND to_timestamp((e.config->>'saleEndsAt')::double precision)>clock_timestamp()+interval '3 minutes'
 AND NOT EXISTS(SELECT 1 FROM primary_orders p WHERE p.event_uuid=e.id AND p.seat_uuid=s.id AND p.status IN ('RESERVED','PAYMENT_AUTHORIZED','ISSUED'))
 AND NOT EXISTS(SELECT 1 FROM primary_issuance_attempts i WHERE i.deployment_id=t.deployment_id AND i.status='SIGNED')
 ORDER BY e.created_at DESC LIMIT 1;
 IF fixture IS NULL THEN RAISE EXCEPTION 'Need a free confirmed seat in a published v2 event with ticket registry and at least 3 minutes until sale closing; no unresolved issuance'; END IF;
 FOREACH outcome IN ARRAY ARRAY['REVERTED','CONFIRMED'] LOOP
  n:=clock_timestamp();
  INSERT INTO primary_orders(customer_user_id,customer_wallet,request_key,order_hash,event_uuid,category_uuid,seat_uuid,ticket_deployment_uuid,event_id,category_id,seat_key,face_value_minor,verified_block_number,verified_block_hash,created_at,expires_at)
  SELECT e.organizer_user_id,e.organizer_wallet,gen_random_uuid(),'0x'||replace(gen_random_uuid()::text,'-','')||replace(gen_random_uuid()::text,'-',''),e.id,c.id,s.id,t.id,e.event_id,c.category_id,s.seat_key,c.face_value_minor,e.publication_block_number,e.publication_block_hash,n,n+interval '3 minutes'
  FROM event_seat_inventory s JOIN events e ON e.id=s.event_uuid JOIN ticket_categories c ON c.id=s.category_uuid JOIN ticket_deployments t ON t.manager_deployment_uuid=e.deployment_uuid WHERE s.id=fixture RETURNING * INTO o;
  SELECT deployment_id INTO d FROM ticket_deployments WHERE id=o.ticket_deployment_uuid;
  INSERT INTO primary_fee_quotes(order_uuid,face_value_minor,gas_units,gas_price_wei,eth_eur_minor,buffer_bps,admin_minor,gas_fee_minor,estimation_mode,block_number,block_hash,created_at,expires_at)
  VALUES(o.id,o.face_value_minor,500000,1000000000,300000,2000,100,180,'BUDGET',o.verified_block_number,o.verified_block_hash,n,n+interval '2 minutes') RETURNING * INTO q;
  INSERT INTO primary_mock_payments(order_uuid,quote_uuid,authorized_at) VALUES(o.id,q.id,clock_timestamp());
  INSERT INTO primary_pending_assistance(order_uuid,assistance_mask) VALUES(o.id,7);
  UPDATE primary_orders SET status='PAYMENT_AUTHORIZED' WHERE id=o.id;
  BEGIN UPDATE primary_orders SET status='ISSUED',closed_at=clock_timestamp() WHERE id=o.id; RAISE EXCEPTION 'Missing proof accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
  testnonce:=CASE WHEN outcome='REVERTED' THEN 9000000000 ELSE 9000000001 END;
  INSERT INTO primary_issuance_attempts(order_uuid,ticket_deployment_uuid,deployment_id,signer,nonce,transaction_hash,signed_transaction,gas_limit,gas_price_wei)
  VALUES(o.id,o.ticket_deployment_uuid,d,'0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc',testnonce,'0x'||replace(gen_random_uuid()::text,'-','')||replace(gen_random_uuid()::text,'-',''),'0x01',240000,1000000000);
  BEGIN UPDATE primary_issuance_attempts SET nonce=nonce+1 WHERE order_uuid=o.id; RAISE EXCEPTION 'Signed attempt mutated'; EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN INSERT INTO primary_payment_reversals(order_uuid,reason) VALUES(o.id,'VERIFIED_REVERT'); RAISE EXCEPTION 'Unresolved attempt reversed'; EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN INSERT INTO primary_ticket_assistance(order_uuid,assistance_mask) VALUES(o.id,7); RAISE EXCEPTION 'Unconfirmed assistance activated'; EXCEPTION WHEN check_violation THEN NULL; END;
  IF NOT EXISTS(SELECT 1 FROM ticket_reservations WHERE order_uuid=o.id) THEN RAISE EXCEPTION 'Signed attempt lost hold'; END IF;
  UPDATE primary_issuance_attempts SET status=outcome,receipt_block_number=o.verified_block_number,receipt_block_hash=o.verified_block_hash,gas_used=200000,effective_gas_price=1000000000,token_id=CASE WHEN outcome='CONFIRMED' THEN 2::numeric^255 ELSE NULL END,log_index=CASE WHEN outcome='CONFIRMED' THEN 0 ELSE NULL END,finished_at=clock_timestamp() WHERE order_uuid=o.id;
  IF outcome='CONFIRMED' THEN
   INSERT INTO primary_ticket_assistance(order_uuid,assistance_mask) SELECT order_uuid,assistance_mask FROM primary_pending_assistance WHERE order_uuid=o.id;
  ELSE
   INSERT INTO primary_payment_reversals(order_uuid,reason) VALUES(o.id,'VERIFIED_REVERT');
  END IF;
  DELETE FROM primary_pending_assistance WHERE order_uuid=o.id;
  UPDATE primary_orders SET status=CASE WHEN outcome='CONFIRMED' THEN 'ISSUED' ELSE 'ISSUANCE_FAILED' END,closed_at=clock_timestamp() WHERE id=o.id;
  IF EXISTS(SELECT 1 FROM ticket_reservations WHERE order_uuid=o.id) THEN RAISE EXCEPTION 'Resolved order still holds inventory'; END IF;
  IF NOT EXISTS(SELECT 1 FROM primary_issuance_attempts WHERE order_uuid=o.id AND actual_gas_wei=200000000000000) THEN RAISE EXCEPTION 'Actual gas mismatch'; END IF;
  IF outcome='CONFIRMED' AND NOT EXISTS(SELECT 1 FROM primary_ticket_assistance WHERE order_uuid=o.id AND assistance_mask=7) THEN RAISE EXCEPTION 'Assistance missing'; END IF;
 END LOOP;
 RAISE NOTICE 'Primary issuance SQL assertions passed (synthetic evidence only)';
END $$;
SET CONSTRAINTS ALL IMMEDIATE;
ROLLBACK;
