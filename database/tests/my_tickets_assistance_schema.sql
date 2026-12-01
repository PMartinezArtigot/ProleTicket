-- Local fictional records only. Uses one existing confirmed order, rolls back every change.
BEGIN;
DO $$
DECLARE fixture uuid; rev integer;
BEGIN
 SELECT o.id INTO fixture FROM primary_orders o JOIN primary_issuance_attempts i ON i.order_uuid=o.id AND i.status='CONFIRMED' WHERE o.status='ISSUED' ORDER BY o.created_at DESC LIMIT 1 FOR UPDATE OF o;
 IF fixture IS NULL THEN RAISE EXCEPTION 'Issue a test ticket before running this SQL test'; END IF;
 SELECT revision INTO rev FROM primary_ticket_assistance WHERE order_uuid=fixture;
 IF rev IS NULL THEN
  INSERT INTO primary_ticket_assistance(order_uuid,assistance_mask) VALUES(fixture,3);
  rev:=1;
 END IF;
 BEGIN UPDATE primary_ticket_assistance SET assistance_mask=7 WHERE order_uuid=fixture; RAISE EXCEPTION 'Missing revision accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN UPDATE primary_ticket_assistance SET assistance_mask=128,revision=rev+1 WHERE order_uuid=fixture; RAISE EXCEPTION 'Invalid mask accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
 UPDATE primary_ticket_assistance SET assistance_mask=0,revision=rev+1 WHERE order_uuid=fixture;
 IF NOT EXISTS(SELECT 1 FROM primary_ticket_assistance WHERE order_uuid=fixture AND assistance_mask=0 AND revision=rev+1) THEN RAISE EXCEPTION 'Redaction failed'; END IF;
 BEGIN DELETE FROM primary_ticket_assistance WHERE order_uuid=fixture; RAISE EXCEPTION 'Revision tombstone deleted'; EXCEPTION WHEN check_violation THEN NULL; END;
 UPDATE primary_ticket_assistance SET assistance_mask=5,revision=rev+2 WHERE order_uuid=fixture;
 IF NOT EXISTS(SELECT 1 FROM primary_ticket_assistance WHERE order_uuid=fixture AND assistance_mask=5 AND revision=rev+2) THEN RAISE EXCEPTION 'Reactivation failed'; END IF;
 RAISE NOTICE 'My Tickets assistance schema assertions passed';
END $$;
SET CONSTRAINTS ALL IMMEDIATE;
ROLLBACK;
