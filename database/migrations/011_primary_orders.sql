BEGIN;
-- One reservation and one ticket per order in this sprint foundation.
CREATE TABLE primary_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_user_id uuid NOT NULL REFERENCES users(id),
  customer_wallet varchar(42) NOT NULL CHECK (customer_wallet ~ '^0x[0-9a-f]{40}$'),
  request_key uuid NOT NULL,
  order_hash varchar(66) NOT NULL UNIQUE CHECK (order_hash ~ '^0x[0-9a-f]{64}$' AND order_hash <> '0x'||repeat('0',64)),
  event_uuid uuid NOT NULL REFERENCES events(id),
  category_uuid uuid NOT NULL,
  seat_uuid uuid REFERENCES event_seats(id),
  ticket_deployment_uuid uuid NOT NULL REFERENCES ticket_deployments(id),
  event_id numeric NOT NULL CHECK (event_id=trunc(event_id) AND event_id>0 AND event_id<2::numeric^256),
  category_id numeric NOT NULL CHECK (category_id=trunc(category_id) AND category_id>0 AND category_id<2::numeric^256),
  seat_key varchar(66) NOT NULL CHECK (seat_key ~ '^0x[0-9a-f]{64}$'),
  face_value_minor bigint NOT NULL CHECK (face_value_minor BETWEEN 1 AND 10000000),
  currency char(3) NOT NULL DEFAULT 'EUR' CHECK (currency='EUR'),
  status text NOT NULL DEFAULT 'RESERVED' CHECK (status IN ('RESERVED','CANCELLED','EXPIRED')),
  verified_block_number bigint NOT NULL CHECK (verified_block_number>=0),
  verified_block_hash varchar(66) NOT NULL CHECK (verified_block_hash ~ '^0x[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  closed_at timestamptz,
  FOREIGN KEY (event_uuid,category_uuid) REFERENCES ticket_categories(event_uuid,id),
  UNIQUE(customer_user_id,request_key),
  CHECK ((seat_uuid IS NULL) = (seat_key='0x'||repeat('0',64))),
  CHECK (expires_at>created_at AND expires_at<=created_at+interval '5 minutes'),
  CHECK ((status='RESERVED' AND closed_at IS NULL) OR
         (status<>'RESERVED' AND closed_at IS NOT NULL AND closed_at>=created_at)),
  CHECK (status<>'EXPIRED' OR closed_at>=expires_at),
  CHECK (status<>'CANCELLED' OR closed_at<expires_at)
);
CREATE UNIQUE INDEX primary_orders_active_seat ON primary_orders(event_uuid,seat_uuid)
  WHERE status='RESERVED' AND seat_uuid IS NOT NULL;
CREATE INDEX primary_orders_active_event ON primary_orders(event_uuid,expires_at,category_uuid) WHERE status='RESERVED';
CREATE INDEX primary_orders_customer ON primary_orders(customer_user_id,customer_wallet,created_at DESC,id DESC);
CREATE FUNCTION guard_primary_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e events%ROWTYPE; c ticket_categories%ROWTYPE; t ticket_deployments%ROWTYPE; s event_seat_inventory%ROWTYPE;
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Primary orders are retained' USING ERRCODE='23514'; END IF;
 IF TG_OP='UPDATE' THEN
   IF OLD.status<>'RESERVED' OR NEW.status NOT IN ('CANCELLED','EXPIRED') OR
      (to_jsonb(OLD)-ARRAY['status','closed_at']) IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['status','closed_at']) THEN
     RAISE EXCEPTION 'Invalid primary order transition or immutable fields' USING ERRCODE='23514';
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
CREATE TRIGGER primary_order_guard BEFORE INSERT OR UPDATE OR DELETE ON primary_orders FOR EACH ROW EXECUTE FUNCTION guard_primary_order();
CREATE FUNCTION prevent_primary_order_truncate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Primary orders are retained' USING ERRCODE='23514'; END $$;
CREATE TRIGGER primary_order_no_truncate BEFORE TRUNCATE ON primary_orders FOR EACH STATEMENT EXECUTE FUNCTION prevent_primary_order_truncate();
-- Time-based expiry is effective immediately, even before a later write materializes EXPIRED.
CREATE VIEW ticket_reservations AS SELECT id AS order_uuid,event_uuid,category_uuid,seat_uuid,expires_at
 FROM primary_orders WHERE status='RESERVED' AND expires_at>statement_timestamp();
COMMIT;
