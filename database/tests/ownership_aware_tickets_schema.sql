\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE target record; previous record; existing integer; changed integer; original_mask smallint;
BEGIN
 -- Compare the read model against the latest confirmed history, including generation zero.
 IF EXISTS (
   SELECT 1 FROM primary_orders o JOIN primary_issuance_attempts i ON i.order_uuid=o.id AND i.status='CONFIRMED'
   LEFT JOIN LATERAL (SELECT h.* FROM resale_ownership_history h WHERE h.primary_order_uuid=o.id ORDER BY generation DESC LIMIT 1) h ON true
   LEFT JOIN current_ticket_ownership c ON c.primary_order_uuid=o.id
   WHERE o.status='ISSUED' AND (c.primary_order_uuid IS NULL OR c.generation<>coalesce(h.generation,0)
      OR c.owner_user_id IS DISTINCT FROM coalesce(h.buyer_user_id,o.customer_user_id)
      OR c.owner_wallet::text IS DISTINCT FROM coalesce(h.buyer_wallet::text,o.customer_wallet::text))
 ) OR EXISTS(SELECT 1 FROM current_ticket_ownership GROUP BY primary_order_uuid HAVING count(*)<>1)
 THEN RAISE EXCEPTION 'Ownership projection mismatch'; END IF;
 SELECT c.primary_order_uuid,c.reservation_uuid,c.generation,p.needs_mask
 INTO target FROM current_ticket_ownership c JOIN resale_pending_assistance p ON p.reservation_uuid=c.reservation_uuid
 ORDER BY c.generation DESC,c.primary_order_uuid LIMIT 1;
 IF target.reservation_uuid IS NULL THEN RAISE EXCEPTION 'Complete a resale purchase through S3-09 first'; END IF;
 PERFORM 1 FROM primary_orders WHERE id=target.primary_order_uuid FOR UPDATE;
 SELECT assistance_mask INTO original_mask FROM primary_ticket_assistance WHERE order_uuid=target.primary_order_uuid;
 SELECT revision INTO existing FROM resale_ticket_assistance WHERE reservation_uuid=target.reservation_uuid;
 IF existing IS NULL THEN
   BEGIN
     INSERT INTO resale_ticket_assistance(reservation_uuid,assistance_mask,revision) VALUES(target.reservation_uuid,1,3);
     RAISE EXCEPTION 'Accepted skipped initial revision';
   EXCEPTION WHEN check_violation THEN NULL; END;
   INSERT INTO resale_ticket_assistance(reservation_uuid,assistance_mask,revision) VALUES(target.reservation_uuid,4,2);
   existing:=2;
 END IF;
 IF existing=2147483647 THEN RAISE EXCEPTION 'Revision exhausted; use another test ticket'; END IF;
 UPDATE resale_ticket_assistance SET assistance_mask=0,revision=existing+1 WHERE reservation_uuid=target.reservation_uuid;
 GET DIAGNOSTICS changed=ROW_COUNT;
 IF changed<>1 THEN RAISE EXCEPTION 'Expected one current override'; END IF;
 BEGIN
   UPDATE resale_ticket_assistance SET assistance_mask=8,revision=existing+1 WHERE reservation_uuid=target.reservation_uuid;
   RAISE EXCEPTION 'Accepted stale assistance revision';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
   DELETE FROM resale_ticket_assistance WHERE reservation_uuid=target.reservation_uuid;
   RAISE EXCEPTION 'Accepted deleting assistance revision';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
   INSERT INTO primary_ticket_assistance(order_uuid,assistance_mask) VALUES(target.primary_order_uuid,8);
   RAISE EXCEPTION 'Accepted initial-generation activation after transfer';
 EXCEPTION WHEN check_violation THEN NULL; END;
 IF (SELECT needs_mask FROM resale_pending_assistance WHERE reservation_uuid=target.reservation_uuid) IS DISTINCT FROM target.needs_mask
 OR (SELECT assistance_mask FROM primary_ticket_assistance WHERE order_uuid=target.primary_order_uuid) IS DISTINCT FROM original_mask
 THEN RAISE EXCEPTION 'Prior assistance changed'; END IF;

 SELECT r.id AS reservation_uuid INTO previous FROM resale_reservations r
 JOIN resale_listings l ON l.id=r.listing_uuid JOIN resale_pending_assistance p ON p.reservation_uuid=r.id
 WHERE l.primary_order_uuid=target.primary_order_uuid AND r.id<>target.reservation_uuid AND r.status='COMPLETED'
 LIMIT 1;
 IF previous.reservation_uuid IS NOT NULL THEN
   BEGIN
     INSERT INTO resale_ticket_assistance(reservation_uuid,assistance_mask,revision) VALUES(previous.reservation_uuid,1,2);
     RAISE EXCEPTION 'Accepted previous generation';
   EXCEPTION WHEN check_violation THEN NULL; END;
 END IF;
 RAISE NOTICE 'Current ownership, generation isolation, immutable prior preferences, stale revisions and redaction passed; rolling back test changes';
END $$;
ROLLBACK;
