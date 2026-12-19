-- Fictional issuance through the real checkout and issuance guards, once per variant.
DO $$
DECLARE
 v text; k integer:=0; m uuid; td uuid; t uuid; market uuid; e uuid; c uuid; o uuid; q uuid;
 seller uuid; now_at timestamptz; addr text; owner_wallet text:='0x'||repeat('1',40);
 chain_hash text:='0x'||repeat('1',64); block_hash text:='0x'||repeat('2',64);
 pass_group uuid:=gen_random_uuid(); market_group uuid:=gen_random_uuid();
 admin text:='0x'||repeat('a',40);
BEGIN
 IF current_schema() !~ '^pt_resale_test_[a-f0-9]{32}$' OR current_schema() IS NULL THEN
   RAISE EXCEPTION 'Isolated resale test schema required';
 END IF;
 FOR i IN 1..4 LOOP
   td:=gen_random_uuid();
   INSERT INTO users VALUES(td,'ACTIVE');
   INSERT INTO wallet_links VALUES(td,'0x'||repeat(i::text,40));
   INSERT INTO user_roles VALUES(td,'CUSTOMER');
   IF i=1 THEN seller:=td; END IF;
 END LOOP;
 FOREACH v IN ARRAY ARRAY['ERC721','ERC1155'] LOOP
   k:=k+1;
   m:=gen_random_uuid(); t:=gen_random_uuid(); market:=gen_random_uuid(); e:=gen_random_uuid(); c:=gen_random_uuid();
   addr:='0x'||repeat((k+4)::text,40);
   INSERT INTO blockchain_deployments VALUES(m,2,v,31337,'0x'||repeat(k::text,40),chain_hash,block_hash);
   INSERT INTO ticket_deployments(id,deployment_id,manager_deployment_uuid,variant,chain_id,
     manager_contract_address,manager_deployment_block_hash,contract_address,genesis_block_hash,
     deployment_block_number,deployment_block_hash,deployment_tx_hash,runtime_bytecode_hash,creation_bytecode_hash,
     administrator,deployment_gas_used)
   VALUES(t,pass_group,m,v,31337,'0x'||repeat(k::text,40),block_hash,addr,chain_hash,
     3,block_hash,'0x'||repeat(k::text,64),chain_hash,chain_hash,admin,100000);
   INSERT INTO resale_marketplaces(id,deployment_id,ticket_deployment_uuid,ticket_deployment_id,variant,
     chain_id,genesis_block_hash,ticket_address,administrator,contract_address,deployment_key,deployment_tx_hash,
     deployment_block_number,deployment_block_hash,creation_bytecode_hash,runtime_bytecode_hash,deployment_gas_used)
   VALUES(market,market_group,t,pass_group,v,31337,chain_hash,addr,admin,'0x'||repeat((k+6)::text,40),
     '0x'||repeat((k+3)::text,64),'0x'||repeat((k+4)::text,64),4,block_hash,chain_hash,chain_hash,200000);
   now_at:=clock_timestamp();
   INSERT INTO events VALUES(e,2,chain_hash,m,1,jsonb_build_object(
     'saleStartsAt',floor(extract(epoch FROM now_at))-60,
     'saleEndsAt',floor(extract(epoch FROM now_at))+1200,
     'resaleEndsAt',floor(extract(epoch FROM now_at))+3600));
   INSERT INTO ticket_categories VALUES(c,e,1,4000,3500,false);
   INSERT INTO primary_orders(customer_user_id,customer_wallet,request_key,order_hash,event_uuid,category_uuid,
     ticket_deployment_uuid,event_id,category_id,seat_key,face_value_minor,verified_block_number,verified_block_hash,
     created_at,expires_at)
   VALUES(seller,owner_wallet,gen_random_uuid(),'0x'||repeat((k+5)::text,64),e,c,t,1,1,'0x'||repeat('0',64),
     4000,5,block_hash,now_at,now_at+interval '3 minutes') RETURNING id INTO o;
   INSERT INTO primary_fee_quotes(order_uuid,face_value_minor,gas_units,gas_price_wei,eth_eur_minor,buffer_bps,
     admin_minor,gas_fee_minor,estimation_mode,block_number,block_hash,created_at,expires_at)
   VALUES(o,4000,500000,1000000000,300000,2000,100,180,'BUDGET',5,block_hash,now_at,now_at+interval '2 minutes')
     RETURNING id INTO q;
   INSERT INTO primary_mock_payments VALUES(o,q,clock_timestamp());
   UPDATE primary_orders SET status='PAYMENT_AUTHORIZED' WHERE id=o;
   INSERT INTO primary_issuance_attempts(order_uuid,ticket_deployment_uuid,deployment_id,signer,nonce,
      transaction_hash,signed_transaction,gas_limit,gas_price_wei)
   VALUES(o,t,pass_group,'0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc',k,'0x'||repeat((k+4)::text,64),'0x01',250000,1000000000);
   UPDATE primary_issuance_attempts SET status='CONFIRMED',receipt_block_number=6,receipt_block_hash=block_hash,
      gas_used=200000,effective_gas_price=1000000000,token_id=1,log_index=0,finished_at=clock_timestamp()
      WHERE order_uuid=o;
   UPDATE primary_orders SET status='ISSUED',closed_at=clock_timestamp() WHERE id=o;
   INSERT INTO primary_ticket_assistance(order_uuid,assistance_mask) VALUES(o,3);
 END LOOP;
END $$;
