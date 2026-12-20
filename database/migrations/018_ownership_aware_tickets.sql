BEGIN;
-- Current ownership is a read model. Original purchase and historical receipts never change.
-- Only a completed BUY with a confirmed receipt advances the generation.
CREATE VIEW current_ticket_ownership AS
 SELECT o.id AS primary_order_uuid,o.customer_user_id AS owner_user_id,
        o.customer_wallet AS owner_wallet,0::bigint AS generation,
        NULL::uuid AS reservation_uuid,NULL::uuid AS listing_uuid
 FROM primary_orders o JOIN primary_issuance_attempts i ON i.order_uuid=o.id AND i.status='CONFIRMED'
 WHERE o.status='ISSUED' AND NOT EXISTS (
   SELECT 1 FROM resale_ownership_history h WHERE h.primary_order_uuid=o.id)
 UNION ALL
 SELECT l.primary_order_uuid,r.actor_user_id,r.actor_wallet,l.owner_generation+1,r.id,l.id
 FROM resale_reservations r JOIN resale_transaction_attempts a ON a.reservation_uuid=r.id AND a.operation='BUY' AND a.status='CONFIRMED'
 JOIN resale_listings l ON l.id=r.listing_uuid AND l.id=a.listing_uuid AND l.status='FILLED'
 JOIN primary_orders o ON o.id=l.primary_order_uuid AND o.status='ISSUED'
 WHERE r.kind='BUY' AND r.status='COMPLETED'
 AND NOT EXISTS (SELECT 1 FROM resale_ownership_history h
   WHERE h.primary_order_uuid=l.primary_order_uuid AND h.generation>l.owner_generation+1);

-- Only an override is stored here. The immutable captured preference in migration 017
-- is revision 1 for this reservation, including zero (no assistance).
-- No transfer copies the previous owner's assistance.
CREATE TABLE resale_ticket_assistance (
 reservation_uuid uuid PRIMARY KEY REFERENCES resale_pending_assistance(reservation_uuid),
 assistance_mask smallint NOT NULL CHECK(assistance_mask BETWEEN 0 AND 127),
 revision integer NOT NULL CHECK(revision>=2),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION guard_resale_assistance_edit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid;
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Use redaction to retain edit revision' USING ERRCODE='23514'; END IF;
 SELECT l.primary_order_uuid INTO target FROM resale_reservations r JOIN resale_listings l ON l.id=r.listing_uuid WHERE r.id=NEW.reservation_uuid;
 -- Same lock as confirmed settlement, without taking a listing lock after it.
 PERFORM 1 FROM primary_orders WHERE id=target FOR UPDATE;
 IF NOT EXISTS(SELECT 1 FROM current_ticket_ownership c WHERE c.primary_order_uuid=target AND c.reservation_uuid=NEW.reservation_uuid)
 THEN RAISE EXCEPTION 'Assistance belongs to a different or unresolved ownership generation' USING ERRCODE='23514'; END IF;
 IF (TG_OP='INSERT' AND NEW.revision<>2) OR
    (TG_OP='UPDATE' AND (NEW.reservation_uuid IS DISTINCT FROM OLD.reservation_uuid OR NEW.revision<>OLD.revision+1))
 THEN RAISE EXCEPTION 'Invalid assistance revision' USING ERRCODE='23514'; END IF;
 NEW.updated_at:=clock_timestamp(); RETURN NEW;
END $$;
CREATE TRIGGER resale_assistance_edit_guard BEFORE INSERT OR UPDATE OR DELETE ON resale_ticket_assistance
 FOR EACH ROW EXECUTE FUNCTION guard_resale_assistance_edit();
CREATE TRIGGER resale_assistance_edit_no_truncate BEFORE TRUNCATE ON resale_ticket_assistance
 FOR EACH STATEMENT EXECUTE FUNCTION resale_reject_change();

-- Legacy primary preference rows are retained but no longer editable after transfer.
CREATE FUNCTION guard_primary_assistance_generation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM 1 FROM primary_orders WHERE id=NEW.order_uuid FOR UPDATE;
 IF EXISTS(SELECT 1 FROM resale_ownership_history h WHERE h.primary_order_uuid=NEW.order_uuid)
 THEN RAISE EXCEPTION 'Initial assistance generation no longer owns ticket' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER primary_assistance_generation_guard BEFORE INSERT OR UPDATE ON primary_ticket_assistance
 FOR EACH ROW EXECUTE FUNCTION guard_primary_assistance_generation();
COMMIT;
