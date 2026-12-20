\set ON_ERROR_STOP on
BEGIN;
DO $$
BEGIN
 IF to_regclass('resale_pending_assistance') IS NULL THEN
   RAISE EXCEPTION 'Apply migration 017 before testing';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='resale_pending_assistance'::regclass
   AND contype='f' AND confrelid='resale_mock_payments'::regclass) THEN
   RAISE EXCEPTION 'Missing payment-bound assistance foreign key';
 END IF;
 IF (SELECT count(*) FROM pg_trigger WHERE tgrelid='resale_pending_assistance'::regclass
   AND NOT tgisinternal AND tgenabled='O'
   AND tgname IN ('resale_assistance_guard','resale_assistance_retention','resale_assistance_no_truncate'))<>3 THEN
   RAISE EXCEPTION 'Missing enabled private assistance guards';
 END IF;
 IF resale_gas_minor(1,1,0)<>1 OR resale_gas_minor(500000::numeric*1000000000,300000,2000)<>180 THEN
   RAISE EXCEPTION 'Incorrect integer gas ceiling';
 END IF;
 IF EXISTS(SELECT 1 FROM resale_pending_assistance s JOIN resale_reservations r ON r.id=s.reservation_uuid
   JOIN resale_mock_payments p ON p.reservation_uuid=s.reservation_uuid
   WHERE r.kind<>'BUY' OR p.decision<>'CAPTURED' OR s.needs_mask NOT BETWEEN 0 AND 127) THEN
   RAISE EXCEPTION 'Invalid private assistance projection';
 END IF;
 -- Verify immutability without changing existing records, when present.
 IF EXISTS(SELECT 1 FROM resale_pending_assistance) THEN
   BEGIN
     UPDATE resale_pending_assistance SET needs_mask=needs_mask WHERE reservation_uuid=(SELECT reservation_uuid FROM resale_pending_assistance LIMIT 1);
     RAISE EXCEPTION 'Private assistance history was mutable';
   EXCEPTION WHEN check_violation THEN NULL;
   END;
 END IF;
 RAISE NOTICE 'Resale checkout schema, private evidence guards and gas arithmetic validated';
END $$;
ROLLBACK;
