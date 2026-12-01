BEGIN;
-- Zero is a redacted tombstone, not an active request. Keep revision for stale-edit protection.
ALTER TABLE primary_ticket_assistance DROP CONSTRAINT primary_ticket_assistance_assistance_mask_check;
ALTER TABLE primary_ticket_assistance ADD CONSTRAINT primary_ticket_assistance_mask CHECK(assistance_mask BETWEEN 0 AND 127),
 ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 ADD COLUMN updated_at timestamptz NOT NULL DEFAULT clock_timestamp();
DROP TRIGGER primary_assistance_activation_guard ON primary_ticket_assistance;
CREATE FUNCTION guard_primary_assistance_edit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s text; a text;
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Use redaction to retain edit revision' USING ERRCODE='23514'; END IF;
 SELECT status INTO s FROM primary_orders WHERE id=NEW.order_uuid FOR UPDATE;
 SELECT status INTO a FROM primary_issuance_attempts WHERE order_uuid=NEW.order_uuid;
 IF a IS DISTINCT FROM 'CONFIRMED' THEN RAISE EXCEPTION 'Confirmed issuance required' USING ERRCODE='23514'; END IF;
 IF TG_OP='INSERT' THEN
   IF NEW.revision<>1 OR NEW.assistance_mask=0 OR NOT (s='ISSUED' OR (s='PAYMENT_AUTHORIZED' AND EXISTS(SELECT 1 FROM primary_pending_assistance p WHERE p.order_uuid=NEW.order_uuid AND p.assistance_mask=NEW.assistance_mask))) THEN
     RAISE EXCEPTION 'Invalid assistance activation' USING ERRCODE='23514'; END IF;
 ELSE
   IF s IS DISTINCT FROM 'ISSUED' OR NEW.order_uuid IS DISTINCT FROM OLD.order_uuid OR NEW.activated_at IS DISTINCT FROM OLD.activated_at OR NEW.revision<>OLD.revision+1 THEN
     RAISE EXCEPTION 'Invalid assistance revision' USING ERRCODE='23514'; END IF;
 END IF;
 NEW.updated_at=clock_timestamp(); RETURN NEW;
END $$;
CREATE TRIGGER primary_assistance_edit_guard BEFORE INSERT OR UPDATE OR DELETE ON primary_ticket_assistance FOR EACH ROW EXECUTE FUNCTION guard_primary_assistance_edit();
CREATE TRIGGER primary_assistance_no_truncate BEFORE TRUNCATE ON primary_ticket_assistance FOR EACH STATEMENT EXECUTE FUNCTION immutable_checkout_record();
CREATE INDEX primary_orders_issued_customer ON primary_orders(customer_user_id,customer_wallet,id) WHERE status='ISSUED';
COMMIT;
