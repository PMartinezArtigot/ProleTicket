BEGIN;
ALTER TABLE primary_orders DROP CONSTRAINT primary_orders_checkout_status, DROP CONSTRAINT primary_orders_checkout_closed;
ALTER TABLE primary_orders ADD CONSTRAINT primary_orders_issuance_status CHECK(status IN ('RESERVED','CANCELLED','EXPIRED','PAYMENT_AUTHORIZED','ISSUED','ISSUANCE_FAILED')),
 ADD CONSTRAINT primary_orders_issuance_closed CHECK ((status IN ('RESERVED','PAYMENT_AUTHORIZED') AND closed_at IS NULL) OR (status IN ('CANCELLED','EXPIRED','ISSUED','ISSUANCE_FAILED') AND closed_at IS NOT NULL AND closed_at>=created_at));
-- PAYMENT_AUTHORIZED remains the inventory hold while a signed transaction is unresolved.
CREATE TABLE primary_issuance_attempts (
 order_uuid uuid PRIMARY KEY REFERENCES primary_mock_payments(order_uuid),
 ticket_deployment_uuid uuid NOT NULL REFERENCES ticket_deployments(id),
 deployment_id uuid NOT NULL,
 signer varchar(42) NOT NULL CHECK(signer ~ '^0x[0-9a-f]{40}$'),
 nonce bigint NOT NULL CHECK(nonce>=0),
 transaction_hash varchar(66) NOT NULL CHECK(transaction_hash ~ '^0x[0-9a-f]{64}$'),
 signed_transaction text NOT NULL CHECK(signed_transaction ~ '^0x[0-9a-f]+$'),
 gas_limit numeric NOT NULL CHECK(gas_limit>0 AND gas_limit=trunc(gas_limit)),
 gas_price_wei numeric NOT NULL CHECK(gas_price_wei>0 AND gas_price_wei=trunc(gas_price_wei)),
 status text NOT NULL DEFAULT 'SIGNED' CHECK(status IN ('SIGNED','CONFIRMED','REVERTED')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 receipt_block_number bigint CHECK(receipt_block_number>=0), receipt_block_hash varchar(66) CHECK(receipt_block_hash ~ '^0x[0-9a-f]{64}$'),
 gas_used numeric CHECK(gas_used>0 AND gas_used=trunc(gas_used)), effective_gas_price numeric CHECK(effective_gas_price>=0 AND effective_gas_price=trunc(effective_gas_price)),
 actual_gas_wei numeric GENERATED ALWAYS AS (gas_used*effective_gas_price) STORED,
 token_id numeric CHECK(token_id>0 AND token_id=trunc(token_id) AND token_id<2::numeric^256),
 log_index integer CHECK(log_index>=0), finished_at timestamptz,
 UNIQUE(deployment_id,signer,nonce), UNIQUE(deployment_id,transaction_hash), UNIQUE(ticket_deployment_uuid,token_id),
 CHECK((status='SIGNED' AND receipt_block_number IS NULL AND receipt_block_hash IS NULL AND gas_used IS NULL AND effective_gas_price IS NULL AND token_id IS NULL AND log_index IS NULL AND finished_at IS NULL) OR
 (status IN ('CONFIRMED','REVERTED') AND receipt_block_number IS NOT NULL AND receipt_block_hash IS NOT NULL AND gas_used IS NOT NULL AND effective_gas_price IS NOT NULL AND finished_at IS NOT NULL AND finished_at>=created_at AND ((status='CONFIRMED' AND token_id IS NOT NULL AND log_index IS NOT NULL) OR (status='REVERTED' AND token_id IS NULL AND log_index IS NULL))))
);
CREATE UNIQUE INDEX primary_issuance_one_unresolved ON primary_issuance_attempts(deployment_id) WHERE status='SIGNED';
CREATE TABLE primary_payment_reversals (
 order_uuid uuid PRIMARY KEY REFERENCES primary_issuance_attempts(order_uuid), reversed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 reason text NOT NULL CHECK(reason='VERIFIED_REVERT')
);
-- Active private assistance is bound to the initial ownership generation (issuance tx + log).
-- No staff/customer read API yet: future holder verification must check the latest ownership event.
CREATE TABLE primary_ticket_assistance (
 order_uuid uuid PRIMARY KEY REFERENCES primary_issuance_attempts(order_uuid),
 assistance_mask smallint NOT NULL CHECK(assistance_mask BETWEEN 1 AND 127),
 activated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION guard_issuance_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Issuance evidence retained' USING ERRCODE='23514'; END IF;
 IF TG_OP='INSERT' THEN
   IF NEW.status<>'SIGNED' OR NOT EXISTS(SELECT 1 FROM primary_orders o JOIN ticket_deployments t ON t.id=o.ticket_deployment_uuid WHERE o.id=NEW.order_uuid AND o.status='PAYMENT_AUTHORIZED' AND t.id=NEW.ticket_deployment_uuid AND t.deployment_id=NEW.deployment_id) THEN RAISE EXCEPTION 'Invalid issuance identity' USING ERRCODE='23514'; END IF;
 ELSE
   IF OLD.status<>'SIGNED' OR NEW.status NOT IN ('CONFIRMED','REVERTED') OR (to_jsonb(OLD)-ARRAY['status','receipt_block_number','receipt_block_hash','gas_used','effective_gas_price','actual_gas_wei','token_id','log_index','finished_at']) IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['status','receipt_block_number','receipt_block_hash','gas_used','effective_gas_price','actual_gas_wei','token_id','log_index','finished_at']) THEN RAISE EXCEPTION 'Invalid issuance transition' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER primary_issuance_guard BEFORE INSERT OR UPDATE OR DELETE ON primary_issuance_attempts FOR EACH ROW EXECUTE FUNCTION guard_issuance_attempt();
CREATE TRIGGER primary_issuance_no_truncate BEFORE TRUNCATE ON primary_issuance_attempts FOR EACH STATEMENT EXECUTE FUNCTION immutable_checkout_record();
CREATE FUNCTION guard_issuance_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='primary_payment_reversals' THEN
   IF NOT EXISTS(SELECT 1 FROM primary_issuance_attempts WHERE order_uuid=NEW.order_uuid AND status='REVERTED') THEN RAISE EXCEPTION 'Reversal requires reverted receipt' USING ERRCODE='23514'; END IF;
 ELSE
   IF NOT EXISTS(SELECT 1 FROM primary_issuance_attempts i JOIN primary_pending_assistance p USING(order_uuid) WHERE i.order_uuid=NEW.order_uuid AND i.status='CONFIRMED' AND p.assistance_mask=NEW.assistance_mask) THEN RAISE EXCEPTION 'Assistance activation requires confirmed issuance' USING ERRCODE='23514'; END IF;
 END IF; RETURN NEW;
END $$;
CREATE TRIGGER primary_reversal_guard BEFORE INSERT ON primary_payment_reversals FOR EACH ROW EXECUTE FUNCTION guard_issuance_outcome();
CREATE TRIGGER primary_assistance_activation_guard BEFORE INSERT ON primary_ticket_assistance FOR EACH ROW EXECUTE FUNCTION guard_issuance_outcome();
CREATE TRIGGER primary_reversal_immutable BEFORE UPDATE OR DELETE ON primary_payment_reversals FOR EACH ROW EXECUTE FUNCTION immutable_checkout_record();
CREATE TRIGGER primary_reversal_no_truncate BEFORE TRUNCATE ON primary_payment_reversals FOR EACH STATEMENT EXECUTE FUNCTION immutable_checkout_record();
CREATE OR REPLACE FUNCTION checkout_payment_consistency() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM primary_orders WHERE id=NEW.order_uuid AND status IN ('PAYMENT_AUTHORIZED','ISSUED','ISSUANCE_FAILED')) THEN RAISE EXCEPTION 'Payment requires authorized order' USING ERRCODE='23514'; END IF; RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION guard_primary_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e events%ROWTYPE; c ticket_categories%ROWTYPE; t ticket_deployments%ROWTYPE; s event_seat_inventory%ROWTYPE;
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Primary orders are retained' USING ERRCODE='23514'; END IF;
 IF TG_OP='UPDATE' THEN
   IF NOT ((OLD.status='RESERVED' AND NEW.status IN ('CANCELLED','EXPIRED','PAYMENT_AUTHORIZED')) OR (OLD.status='PAYMENT_AUTHORIZED' AND NEW.status IN ('ISSUED','ISSUANCE_FAILED'))) OR
      (to_jsonb(OLD)-ARRAY['status','closed_at']) IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['status','closed_at']) THEN
     RAISE EXCEPTION 'Invalid primary order transition or immutable fields' USING ERRCODE='23514';
   END IF;
   IF NEW.status='PAYMENT_AUTHORIZED' AND (OLD.expires_at<=clock_timestamp() OR NOT EXISTS(SELECT 1 FROM primary_mock_payments WHERE order_uuid=OLD.id)) THEN
      RAISE EXCEPTION 'Missing authorization or expired hold' USING ERRCODE='23514';
   END IF;
   IF NEW.status='ISSUED' AND NOT EXISTS(SELECT 1 FROM primary_issuance_attempts WHERE order_uuid=OLD.id AND status='CONFIRMED') THEN
     RAISE EXCEPTION 'Verified issuance evidence required' USING ERRCODE='23514';
   END IF;
   IF NEW.status='ISSUANCE_FAILED' AND NOT EXISTS(SELECT 1 FROM primary_payment_reversals WHERE order_uuid=OLD.id) THEN
     RAISE EXCEPTION 'Verified reversal required' USING ERRCODE='23514';
   END IF;
   RETURN NEW;
 END IF;
 -- Parent row lock is shared by all reservation writers. SQL cannot independently verify chain capacity.
 SELECT * INTO e FROM events WHERE id=NEW.event_uuid FOR UPDATE;
 SELECT * INTO c FROM ticket_categories WHERE id=NEW.category_uuid AND event_uuid=NEW.event_uuid;
 SELECT * INTO t FROM ticket_deployments WHERE id=NEW.ticket_deployment_uuid;
 IF e.id IS NULL OR c.id IS NULL OR t.id IS NULL OR e.contract_version<>2 OR e.publication_tx_hash IS NULL OR
    e.deployment_uuid IS DISTINCT FROM t.manager_deployment_uuid OR e.event_id IS DISTINCT FROM NEW.event_id OR
    c.category_id IS DISTINCT FROM NEW.category_id OR c.face_value_minor IS DISTINCT FROM NEW.face_value_minor OR
    c.assigned_seating IS DISTINCT FROM (NEW.seat_uuid IS NOT NULL) OR
    NEW.expires_at>to_timestamp((e.config->>'saleEndsAt')::double precision) OR NEW.status<>'RESERVED' THEN
   RAISE EXCEPTION 'Order does not match confirmed event/category/deployment' USING ERRCODE='23514';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM wallet_links WHERE address=NEW.customer_wallet AND user_id=NEW.customer_user_id) THEN
   RAISE EXCEPTION 'Order wallet not linked to customer' USING ERRCODE='23514';
 END IF;
 IF NEW.seat_uuid IS NOT NULL THEN
   SELECT * INTO s FROM event_seat_inventory WHERE id=NEW.seat_uuid AND event_uuid=NEW.event_uuid AND category_uuid=NEW.category_uuid;
   IF s.id IS NULL OR NOT s.registration_confirmed OR s.seat_key IS DISTINCT FROM NEW.seat_key THEN
     RAISE EXCEPTION 'Seat does not match confirmed inventory' USING ERRCODE='23514';
   END IF;
 END IF;
 RETURN NEW;
END $$;

-- A final receipt and order transition must commit together, with pending assistance removed.
CREATE FUNCTION check_issuance_commit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s text; a text; BEGIN
 SELECT status INTO s FROM primary_orders WHERE id=NEW.order_uuid;
 SELECT status INTO a FROM primary_issuance_attempts WHERE order_uuid=NEW.order_uuid;
 IF (a='SIGNED' AND s<>'PAYMENT_AUTHORIZED') OR (a='CONFIRMED' AND s<>'ISSUED') OR (a='REVERTED' AND s<>'ISSUANCE_FAILED') THEN RAISE EXCEPTION 'Issuance/order mismatch' USING ERRCODE='23514'; END IF;
 IF a<>'SIGNED' AND EXISTS(SELECT 1 FROM primary_pending_assistance WHERE order_uuid=NEW.order_uuid) THEN RAISE EXCEPTION 'Pending assistance not resolved' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER issuance_commit_guard AFTER INSERT OR UPDATE ON primary_issuance_attempts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_issuance_commit();
COMMIT;
