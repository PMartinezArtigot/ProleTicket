BEGIN;
-- Replace only the original status-related CHECK constraints; retain immutable identity/expiry constraints.
DO $$ DECLARE c record; BEGIN
 FOR c IN SELECT conname FROM pg_constraint WHERE conrelid='primary_orders'::regclass AND contype='c' AND pg_get_constraintdef(oid) ~ '\mstatus\M' LOOP
  EXECUTE format('ALTER TABLE primary_orders DROP CONSTRAINT %I',c.conname);
 END LOOP;
END $$;
ALTER TABLE primary_orders ADD CONSTRAINT primary_orders_checkout_status CHECK(status IN ('RESERVED','CANCELLED','EXPIRED','PAYMENT_AUTHORIZED')),
 ADD CONSTRAINT primary_orders_checkout_closed CHECK ((status IN ('RESERVED','PAYMENT_AUTHORIZED') AND closed_at IS NULL) OR (status IN ('CANCELLED','EXPIRED') AND closed_at IS NOT NULL AND closed_at>=created_at)),
 ADD CONSTRAINT primary_orders_checkout_expired CHECK(status<>'EXPIRED' OR closed_at>=expires_at),
 ADD CONSTRAINT primary_orders_checkout_cancelled CHECK(status<>'CANCELLED' OR closed_at<expires_at);
DROP INDEX primary_orders_active_seat;
CREATE UNIQUE INDEX primary_orders_active_seat ON primary_orders(event_uuid,seat_uuid) WHERE status IN ('RESERVED','PAYMENT_AUTHORIZED') AND seat_uuid IS NOT NULL;
DROP INDEX primary_orders_active_event;
CREATE INDEX primary_orders_active_event ON primary_orders(event_uuid,expires_at,category_uuid) WHERE status IN ('RESERVED','PAYMENT_AUTHORIZED');
CREATE OR REPLACE VIEW ticket_reservations AS SELECT id AS order_uuid,event_uuid,category_uuid,seat_uuid,expires_at FROM primary_orders WHERE status='PAYMENT_AUTHORIZED' OR (status='RESERVED' AND expires_at>statement_timestamp());
CREATE TABLE primary_fee_quotes (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_uuid uuid NOT NULL REFERENCES primary_orders(id),
 face_value_minor bigint NOT NULL CHECK(face_value_minor BETWEEN 1 AND 10000000),
 gas_units numeric NOT NULL CHECK(gas_units=trunc(gas_units) AND gas_units BETWEEN 1 AND 30000000),
 gas_price_wei numeric NOT NULL CHECK(gas_price_wei=trunc(gas_price_wei) AND gas_price_wei BETWEEN 1 AND 100000000000000),
 eth_eur_minor bigint NOT NULL CHECK(eth_eur_minor BETWEEN 1 AND 100000000),
 buffer_bps integer NOT NULL CHECK(buffer_bps BETWEEN 0 AND 10000),
 admin_minor bigint NOT NULL CHECK(admin_minor BETWEEN 0 AND 100000),
 gas_fee_minor bigint NOT NULL CHECK(gas_fee_minor>=1),
 management_fee_minor bigint GENERATED ALWAYS AS (gas_fee_minor+admin_minor) STORED,
 total_minor bigint GENERATED ALWAYS AS (face_value_minor+gas_fee_minor+admin_minor) STORED,
 estimation_mode text NOT NULL CHECK(estimation_mode IN ('BUDGET','LIVE')),
 block_number bigint NOT NULL CHECK(block_number>=0), block_hash varchar(66) NOT NULL CHECK(block_hash ~ '^0x[0-9a-f]{64}$'),
 created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
 CHECK(expires_at>created_at AND expires_at<=created_at+interval '120 seconds'),
 CHECK((gas_fee_minor-1)*10000000000000000000000::numeric < gas_units*gas_price_wei*eth_eur_minor*(10000+buffer_bps) AND gas_fee_minor*10000000000000000000000::numeric >= gas_units*gas_price_wei*eth_eur_minor*(10000+buffer_bps)),
 UNIQUE(order_uuid,id)
);
CREATE INDEX primary_fee_quotes_order ON primary_fee_quotes(order_uuid,created_at DESC);
CREATE TABLE primary_mock_payments (
 order_uuid uuid PRIMARY KEY REFERENCES primary_orders(id), quote_uuid uuid NOT NULL,
 authorized_at timestamptz NOT NULL, FOREIGN KEY(order_uuid,quote_uuid) REFERENCES primary_fee_quotes(order_uuid,id)
);
-- Pending selections are private; no active staff-facing request until verified issuance.
CREATE TABLE primary_pending_assistance (
 order_uuid uuid PRIMARY KEY REFERENCES primary_mock_payments(order_uuid),
 assistance_mask smallint NOT NULL CHECK(assistance_mask BETWEEN 1 AND 127),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION guard_checkout_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o primary_orders%ROWTYPE; q primary_fee_quotes%ROWTYPE;
BEGIN
 SELECT * INTO o FROM primary_orders WHERE id=NEW.order_uuid FOR UPDATE;
 IF o.status IS DISTINCT FROM 'RESERVED' OR o.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'Active hold required' USING ERRCODE='23514'; END IF;
 IF TG_TABLE_NAME='primary_fee_quotes' THEN
   IF NEW.face_value_minor<>o.face_value_minor OR NEW.expires_at>o.expires_at OR NEW.created_at<o.created_at OR NEW.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'Invalid order quote' USING ERRCODE='23514'; END IF;
 ELSE
   SELECT * INTO q FROM primary_fee_quotes WHERE id=NEW.quote_uuid AND order_uuid=o.id;
   IF q.id IS NULL OR q.expires_at<=clock_timestamp() OR NEW.authorized_at<q.created_at OR NEW.authorized_at>=q.expires_at THEN RAISE EXCEPTION 'Valid quote required' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER primary_fee_quote_insert BEFORE INSERT ON primary_fee_quotes FOR EACH ROW EXECUTE FUNCTION guard_checkout_insert();
CREATE TRIGGER primary_mock_payment_insert BEFORE INSERT ON primary_mock_payments FOR EACH ROW EXECUTE FUNCTION guard_checkout_insert();
CREATE FUNCTION immutable_checkout_record() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Checkout evidence is immutable' USING ERRCODE='23514'; END $$;
CREATE TRIGGER primary_fee_quotes_immutable BEFORE UPDATE OR DELETE ON primary_fee_quotes FOR EACH ROW EXECUTE FUNCTION immutable_checkout_record();
CREATE TRIGGER primary_mock_payments_immutable BEFORE UPDATE OR DELETE ON primary_mock_payments FOR EACH ROW EXECUTE FUNCTION immutable_checkout_record();
CREATE TRIGGER primary_fee_quotes_no_truncate BEFORE TRUNCATE ON primary_fee_quotes FOR EACH STATEMENT EXECUTE FUNCTION immutable_checkout_record();
CREATE TRIGGER primary_mock_payments_no_truncate BEFORE TRUNCATE ON primary_mock_payments FOR EACH STATEMENT EXECUTE FUNCTION immutable_checkout_record();
CREATE FUNCTION checkout_payment_consistency() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM primary_orders WHERE id=NEW.order_uuid AND status='PAYMENT_AUTHORIZED') THEN RAISE EXCEPTION 'Payment requires authorized order' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER primary_payment_consistency AFTER INSERT ON primary_mock_payments DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION checkout_payment_consistency();
CREATE OR REPLACE FUNCTION guard_primary_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e events%ROWTYPE; c ticket_categories%ROWTYPE; t ticket_deployments%ROWTYPE; s event_seat_inventory%ROWTYPE;
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Primary orders are retained' USING ERRCODE='23514'; END IF;
 IF TG_OP='UPDATE' THEN
   IF OLD.status<>'RESERVED' OR NEW.status NOT IN ('CANCELLED','EXPIRED','PAYMENT_AUTHORIZED') OR
      (to_jsonb(OLD)-ARRAY['status','closed_at']) IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['status','closed_at']) THEN
     RAISE EXCEPTION 'Invalid primary order transition or immutable fields' USING ERRCODE='23514';
   END IF;
   IF NEW.status='PAYMENT_AUTHORIZED' AND (OLD.expires_at<=clock_timestamp() OR NOT EXISTS(SELECT 1 FROM primary_mock_payments WHERE order_uuid=OLD.id)) THEN
      RAISE EXCEPTION 'Missing authorization or expired hold' USING ERRCODE='23514';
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
COMMIT;
