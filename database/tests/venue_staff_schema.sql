BEGIN;
DO $$
DECLARE
  row_data venue_staff_permission_evidence%ROWTYPE;
BEGIN
  IF (SELECT count(*) FROM pg_trigger WHERE tgrelid='venue_staff_permission_evidence'::regclass
      AND tgname IN ('venue_staff_evidence_immutable','venue_staff_evidence_no_truncate')
      AND tgenabled='O')<>2 THEN RAISE EXCEPTION 'Missing staff evidence retention guards'; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='venue_staff_permission_evidence'::regclass
    AND contype='f' AND confrelid='events'::regclass) THEN
    RAISE EXCEPTION 'Missing event-generation foreign key';
  END IF;
  IF EXISTS(SELECT 1 FROM venue_staff_permission_evidence a JOIN events e ON e.id=a.event_uuid
    WHERE a.manager_deployment_uuid<>e.deployment_uuid OR a.event_id<>e.event_id OR (a.approved AND a.staff_user_id IS NULL))
    THEN RAISE EXCEPTION 'Staff evidence violates event binding'; END IF;
  IF EXISTS(
    (SELECT * FROM event_venue_staff_assignments EXCEPT SELECT * FROM (SELECT DISTINCT ON (event_uuid,staff_wallet) *
      FROM venue_staff_permission_evidence ORDER BY event_uuid,staff_wallet,block_number DESC,log_index DESC) expected)
  ) THEN RAISE EXCEPTION 'Incorrect latest staff projection'; END IF;
  SELECT * INTO row_data FROM venue_staff_permission_evidence LIMIT 1;
  IF FOUND THEN
    BEGIN
      UPDATE venue_staff_permission_evidence SET approved=NOT approved WHERE id=row_data.id;
      RAISE EXCEPTION 'Evidence mutation accepted';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
      DELETE FROM venue_staff_permission_evidence WHERE id=row_data.id;
      RAISE EXCEPTION 'Evidence deletion accepted';
    EXCEPTION WHEN check_violation THEN NULL; END;
    row_data.id:=gen_random_uuid();
    BEGIN
      INSERT INTO venue_staff_permission_evidence SELECT (row_data).*;
      RAISE EXCEPTION 'Duplicate evidence accepted';
    EXCEPTION WHEN unique_violation THEN NULL; END;
    row_data.event_id:=row_data.event_id+1000000;
    row_data.log_index:=row_data.log_index+1000000;
    BEGIN
      INSERT INTO venue_staff_permission_evidence SELECT (row_data).*;
      RAISE EXCEPTION 'Wrong event binding accepted';
    EXCEPTION WHEN foreign_key_violation THEN NULL; END;
  ELSE
    RAISE NOTICE 'No evidence yet: row-level mutation tests will run once a permission is confirmed';
  END IF;
  BEGIN
    TRUNCATE venue_staff_permission_evidence;
    RAISE EXCEPTION 'Registry truncate accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  RAISE NOTICE 'Venue staff schema and immutable evidence checks passed';
END $$;
ROLLBACK;
