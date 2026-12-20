BEGIN;
-- Private operational preferences only. No diagnosis, wallet, NFT metadata or seller preferences.
CREATE TABLE resale_pending_assistance (
  reservation_uuid uuid PRIMARY KEY REFERENCES resale_mock_payments(reservation_uuid),
  needs_mask smallint NOT NULL CHECK(needs_mask BETWEEN 0 AND 127),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION guard_resale_pending_assistance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r resale_reservations%ROWTYPE;
BEGIN
  r:=resale_lock_hold(NEW.reservation_uuid);
  IF r.kind<>'BUY' OR r.status<>'CAPTURED' OR NOT EXISTS(
    SELECT 1 FROM resale_mock_payments WHERE reservation_uuid=r.id AND decision='CAPTURED'
  ) OR EXISTS(SELECT 1 FROM resale_transaction_attempts WHERE reservation_uuid=r.id)
  THEN RAISE EXCEPTION 'Private preferences require an unsigned captured purchase' USING ERRCODE='23514'; END IF;
  NEW.created_at:=clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER resale_assistance_guard BEFORE INSERT ON resale_pending_assistance
  FOR EACH ROW EXECUTE FUNCTION guard_resale_pending_assistance();
CREATE TRIGGER resale_assistance_retention BEFORE UPDATE OR DELETE ON resale_pending_assistance
  FOR EACH ROW EXECUTE FUNCTION resale_reject_change();
CREATE TRIGGER resale_assistance_no_truncate BEFORE TRUNCATE ON resale_pending_assistance
  FOR EACH STATEMENT EXECUTE FUNCTION resale_reject_change();
COMMIT;
