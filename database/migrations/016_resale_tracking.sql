BEGIN;

-- Local resale projection. The application verifies signatures, policy and canonical logs
-- before inserting evidence. Every money amount is a synthetic EUR cent unless marked wei.
-- Resolve the older columns now. PL/pgSQL would otherwise defer these checks until first use.
DO $$
BEGIN
 PERFORM o.id,o.customer_user_id,o.customer_wallet,o.face_value_minor,o.status,o.order_hash,
         a.status,a.token_id,a.receipt_block_number,m.id,m.deployment_id,m.deployment_block_number,
         c.max_resale_price_minor,e.config->>'resaleEndsAt',e.publication_tx_hash
 FROM primary_orders o
 JOIN primary_issuance_attempts a ON a.order_uuid=o.id AND a.ticket_deployment_uuid=o.ticket_deployment_uuid
 JOIN resale_marketplaces m ON m.ticket_deployment_uuid=o.ticket_deployment_uuid
 JOIN ticket_categories c ON c.id=o.category_uuid AND c.event_uuid=o.event_uuid
 JOIN events e ON e.id=o.event_uuid
 LIMIT 0;
 PERFORM w.address,u.status,r.role_name FROM users u JOIN wallet_links w ON w.user_id=u.id
   JOIN user_roles r ON r.user_id=u.id LIMIT 0;
END $$;

CREATE DOMAIN resale_hash AS text CHECK (VALUE ~ '^0x[0-9a-f]{64}$' AND VALUE <> '0x'||repeat('0',64));
CREATE DOMAIN resale_address AS text CHECK (VALUE ~ '^0x[0-9a-f]{40}$' AND VALUE <> '0x'||repeat('0',40));
CREATE DOMAIN resale_uint AS numeric CHECK (VALUE=trunc(VALUE) AND VALUE>=0 AND VALUE<2::numeric^256);
CREATE DOMAIN resale_signature AS text CHECK (length(VALUE)<=8194 AND VALUE ~ '^0x([0-9a-f]{2})+$');

CREATE TABLE resale_listings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  marketplace_uuid uuid NOT NULL REFERENCES resale_marketplaces(id),
  primary_order_uuid uuid NOT NULL REFERENCES primary_issuance_attempts(order_uuid),
  token_id resale_uint NOT NULL CHECK(token_id>0),
  owner_generation bigint NOT NULL CHECK(owner_generation>=0),
  seller_user_id uuid NOT NULL REFERENCES users(id),
  seller_wallet resale_address NOT NULL,
  request_key uuid NOT NULL,
  listing_hash resale_hash NOT NULL UNIQUE, -- EIP-712 digest equals the contract listing ID
  price_minor bigint NOT NULL CHECK(price_minor BETWEEN 0 AND 10000000),
  currency text NOT NULL DEFAULT 'EUR' CHECK(currency='EUR'),
  intent_nonce resale_uint NOT NULL,
  signature resale_signature NOT NULL,
  signature_deadline timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  verified_block_number bigint NOT NULL CHECK(verified_block_number>=0),
  verified_block_hash resale_hash NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','ACTIVE','FAILED','FILLED','CANCELLED','EXPIRED')),
  UNIQUE(seller_user_id,request_key),
  CHECK(isfinite(expires_at) AND signature_deadline>created_at AND signature_deadline<=expires_at),
  CHECK(date_trunc('second',expires_at)=expires_at AND date_trunc('second',signature_deadline)=signature_deadline)
);
CREATE UNIQUE INDEX resale_live_token ON resale_listings(marketplace_uuid,token_id) WHERE status IN ('PENDING','ACTIVE');
CREATE UNIQUE INDEX resale_one_sale_per_owner ON resale_listings(primary_order_uuid,owner_generation) WHERE status='FILLED';
CREATE INDEX resale_catalogue ON resale_listings(marketplace_uuid,expires_at,id) WHERE status='ACTIVE';
CREATE INDEX resale_by_seller ON resale_listings(seller_user_id,created_at DESC);
CREATE INDEX resale_history ON resale_listings(primary_order_uuid,owner_generation DESC);

-- Both kinds use one contention point. Capture retains the slot through unknown RPC outcomes.
CREATE TABLE resale_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_uuid uuid NOT NULL REFERENCES resale_listings(id),
  kind text NOT NULL CHECK(kind IN ('BUY','CANCEL')),
  actor_user_id uuid NOT NULL REFERENCES users(id),
  actor_wallet resale_address NOT NULL,
  request_key uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'HELD' CHECK(status IN ('HELD','DECLINED','EXPIRED','CAPTURED','COMPLETED','REVERSED')),
  UNIQUE(actor_user_id,request_key),
  CHECK(expires_at>created_at AND expires_at<=created_at+interval '5 minutes')
);
CREATE UNIQUE INDEX resale_exclusive_hold ON resale_reservations(listing_uuid) WHERE status IN ('HELD','CAPTURED');
CREATE UNIQUE INDEX resale_one_completion ON resale_reservations(listing_uuid) WHERE status='COMPLETED';
CREATE INDEX resale_expiry ON resale_reservations(expires_at) WHERE status IN ('HELD','CAPTURED');
CREATE INDEX resale_by_customer ON resale_reservations(actor_user_id,created_at DESC);

CREATE TABLE resale_orders (
  reservation_uuid uuid PRIMARY KEY REFERENCES resale_reservations(id),
  order_hash resale_hash NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Integer ceiling prevents binary rounding and undercharging at a fractional cent boundary.
CREATE FUNCTION resale_gas_minor(wei numeric, rate bigint, bps integer) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT div(wei*rate*(10000+bps)+9999999999999999999999::numeric,
             10000000000000000000000::numeric)::bigint
$$;

CREATE TABLE resale_fee_quotes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reservation_uuid uuid NOT NULL REFERENCES resale_reservations(id),
  quote_hash resale_hash NOT NULL UNIQUE, -- opaque bytes32, bound to cancellation consent
  price_minor bigint NOT NULL CHECK(price_minor BETWEEN 0 AND 10000000),
  gas_units bigint NOT NULL CHECK(gas_units BETWEEN 1 AND 30000000),
  gas_price_wei bigint NOT NULL CHECK(gas_price_wei BETWEEN 1 AND 100000000000000),
  eth_eur_minor bigint NOT NULL CHECK(eth_eur_minor BETWEEN 1 AND 100000000),
  buffer_bps integer NOT NULL CHECK(buffer_bps BETWEEN 0 AND 10000),
  admin_minor bigint NOT NULL DEFAULT 0 CHECK(admin_minor BETWEEN 0 AND 100000),
  listing_allocation_minor bigint NOT NULL DEFAULT 0 CHECK(listing_allocation_minor>=0),
  gas_fee_minor bigint GENERATED ALWAYS AS
    (resale_gas_minor(gas_units::numeric*gas_price_wei,eth_eur_minor,buffer_bps)) STORED,
  total_minor bigint GENERATED ALWAYS AS
    (price_minor+admin_minor+listing_allocation_minor+
     resale_gas_minor(gas_units::numeric*gas_price_wei,eth_eur_minor,buffer_bps)) STORED,
  currency text NOT NULL DEFAULT 'EUR' CHECK(currency='EUR'),
  block_number bigint NOT NULL CHECK(block_number>=0),
  block_hash resale_hash NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  UNIQUE(reservation_uuid,id),
  CHECK(expires_at>created_at AND expires_at<=created_at+interval '120 seconds')
);

CREATE TABLE resale_cancellations (
  reservation_uuid uuid PRIMARY KEY REFERENCES resale_reservations(id),
  quote_uuid uuid NOT NULL,
  intent_nonce resale_uint NOT NULL,
  signature_deadline timestamptz NOT NULL CHECK(date_trunc('second',signature_deadline)=signature_deadline),
  intent_hash resale_hash NOT NULL UNIQUE,
  signature resale_signature NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(reservation_uuid,quote_uuid) REFERENCES resale_fee_quotes(reservation_uuid,id)
);
-- One final deterministic fixture decision per reservation. A decline frees the slot.
CREATE TABLE resale_mock_payments (
  reservation_uuid uuid PRIMARY KEY REFERENCES resale_reservations(id),
  quote_uuid uuid NOT NULL UNIQUE,
  mock_reference uuid NOT NULL UNIQUE,
  decision text NOT NULL CHECK(decision IN ('CAPTURED','DECLINED')),
  amount_minor bigint NOT NULL CHECK(amount_minor>0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(reservation_uuid,quote_uuid) REFERENCES resale_fee_quotes(reservation_uuid,id)
);

-- Store the exact bytes before broadcasting. SIGNED includes submitted and unknown outcomes.
CREATE TABLE resale_transaction_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_uuid uuid NOT NULL REFERENCES resale_listings(id),
  reservation_uuid uuid UNIQUE REFERENCES resale_mock_payments(reservation_uuid),
  deployment_id uuid NOT NULL, -- shared by the two marketplaces of this chain generation
  operation text NOT NULL CHECK(operation IN ('LIST','BUY','CANCEL')),
  signer resale_address NOT NULL,
  nonce bigint NOT NULL CHECK(nonce>=0),
  transaction_hash resale_hash NOT NULL,
  signed_transaction text NOT NULL CHECK(signed_transaction ~ '^0x([0-9a-f]{2})+$' AND length(signed_transaction)<=262146),
  gas_limit bigint NOT NULL CHECK(gas_limit BETWEEN 1 AND 30000000),
  gas_price_wei bigint NOT NULL CHECK(gas_price_wei BETWEEN 1 AND 100000000000000),
  eth_eur_minor bigint NOT NULL CHECK(eth_eur_minor BETWEEN 1 AND 100000000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  status text NOT NULL DEFAULT 'SIGNED' CHECK(status IN ('SIGNED','CONFIRMED','REVERTED')),
  receipt_block_number bigint CHECK(receipt_block_number>=0),
  receipt_block_hash resale_hash,
  gas_used bigint CHECK(gas_used>0 AND gas_used<=gas_limit),
  effective_gas_price bigint CHECK(effective_gas_price>=0 AND effective_gas_price<=gas_price_wei),
  log_index integer CHECK(log_index>=0),
  ticket_log_index integer CHECK(ticket_log_index>=0 AND ticket_log_index<log_index),
  finished_at timestamptz,
  UNIQUE(deployment_id,signer,nonce),
  UNIQUE(deployment_id,transaction_hash),
  CHECK((operation='LIST')=(reservation_uuid IS NULL)),
  CHECK(signer=CASE WHEN operation='BUY' THEN '0x14dc79964da2c08b23698b3d3cc7ca32193d9955'
                     ELSE '0x976ea74026e726554db657fa54763abd0c3a0aa9' END),
  CHECK((status='SIGNED' AND num_nonnulls(receipt_block_number,receipt_block_hash,gas_used,effective_gas_price,finished_at)=0)
     OR (status<>'SIGNED' AND num_nonnulls(receipt_block_number,receipt_block_hash,gas_used,effective_gas_price,finished_at)=5
         AND finished_at>=created_at)),
  CHECK((status='CONFIRMED')=(log_index IS NOT NULL)),
  CHECK((status='CONFIRMED' AND operation='BUY')=(ticket_log_index IS NOT NULL))
);
CREATE UNIQUE INDEX resale_one_registration ON resale_transaction_attempts(listing_uuid) WHERE operation='LIST';
CREATE UNIQUE INDEX resale_signer_busy ON resale_transaction_attempts(deployment_id,signer) WHERE status='SIGNED';
CREATE INDEX resale_attempt_history ON resale_transaction_attempts(listing_uuid,operation,status);

CREATE TABLE resale_payment_reversals (
  reservation_uuid uuid PRIMARY KEY REFERENCES resale_mock_payments(reservation_uuid),
  reason text NOT NULL CHECK(reason IN ('VERIFIED_REVERT','EXPIRED_BEFORE_SIGNING')),
  reversed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE platform_gas_ledger (
  attempt_uuid uuid PRIMARY KEY REFERENCES resale_transaction_attempts(id),
  actual_gas_wei numeric NOT NULL CHECK(actual_gas_wei>=0 AND actual_gas_wei=trunc(actual_gas_wei)),
  cost_minor bigint NOT NULL CHECK(cost_minor>=0),
  recovered_listing_minor bigint NOT NULL CHECK(recovered_listing_minor>=0),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- A generation starts at zero for the original issue. Only confirmed transfers advance it.
CREATE VIEW resale_ownership_history AS
 SELECT l.primary_order_uuid, l.marketplace_uuid, l.token_id, l.owner_generation+1 AS generation,
        l.seller_user_id,l.seller_wallet,r.actor_user_id AS buyer_user_id,r.actor_wallet AS buyer_wallet,
        o.order_hash,a.transaction_hash,a.receipt_block_number,a.receipt_block_hash,a.ticket_log_index,
        a.finished_at,l.price_minor
 FROM resale_transaction_attempts a JOIN resale_listings l ON l.id=a.listing_uuid
 JOIN resale_reservations r ON r.id=a.reservation_uuid JOIN resale_orders o ON o.reservation_uuid=r.id
 WHERE a.operation='BUY' AND a.status='CONFIRMED';

CREATE VIEW resale_available_listings AS
 SELECT l.id,l.marketplace_uuid,l.token_id,l.price_minor,l.currency,l.expires_at,l.listing_hash
 FROM resale_listings l WHERE l.status='ACTIVE' AND l.expires_at>statement_timestamp()
 AND NOT EXISTS(SELECT 1 FROM resale_reservations r WHERE r.listing_uuid=l.id AND
    (r.status='CAPTURED' OR (r.status='HELD' AND r.expires_at>statement_timestamp())));

CREATE FUNCTION resale_active_customer(uid uuid, wallet text) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM users u JOIN wallet_links w ON w.user_id=u.id
   JOIN user_roles r ON r.user_id=u.id AND r.role_name='CUSTOMER'
   WHERE u.id=uid AND u.status='ACTIVE' AND w.address=wallet)
$$;

CREATE FUNCTION resale_reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'Resale evidence is retained and immutable (%)',TG_TABLE_NAME USING ERRCODE='23514';
END $$;

CREATE FUNCTION guard_resale_listing() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  origin record;
  last_sale resale_ownership_history%ROWTYPE;
  next_nonce bigint;
  latest_block bigint;
  n timestamptz;
BEGIN
 IF TG_OP='INSERT' THEN
   SELECT o.customer_user_id,o.customer_wallet,o.face_value_minor,c.max_resale_price_minor AS cap,
          a.receipt_block_number,m.deployment_block_number,e.config->>'resaleEndsAt' AS cutoff,e.config->>'saleStartsAt' AS opens
     INTO origin
     FROM primary_orders o
     JOIN primary_issuance_attempts a ON a.order_uuid=o.id AND a.ticket_deployment_uuid=o.ticket_deployment_uuid
     JOIN resale_marketplaces m ON m.ticket_deployment_uuid=o.ticket_deployment_uuid AND m.id=NEW.marketplace_uuid
     JOIN ticket_categories c ON c.id=o.category_uuid AND c.event_uuid=o.event_uuid
     JOIN events e ON e.id=o.event_uuid
    WHERE o.id=NEW.primary_order_uuid AND o.status='ISSUED' AND a.status='CONFIRMED' AND a.token_id=NEW.token_id AND e.publication_tx_hash IS NOT NULL
    FOR UPDATE OF o;
   IF NOT FOUND THEN RAISE EXCEPTION 'Missing matching confirmed issue' USING ERRCODE='23514'; END IF;
   SELECT * INTO last_sale FROM resale_ownership_history WHERE primary_order_uuid=NEW.primary_order_uuid
    ORDER BY generation DESC LIMIT 1;
   -- Each confirmed registration, sale or cancellation consumes one on-chain token nonce.
   SELECT count(*),max(a.receipt_block_number) INTO next_nonce,latest_block
     FROM resale_transaction_attempts a JOIN resale_listings prior ON prior.id=a.listing_uuid
    WHERE prior.primary_order_uuid=NEW.primary_order_uuid AND a.status='CONFIRMED';
   n:=clock_timestamp();
   NEW.created_at:=n;
   IF NEW.status<>'PENDING' OR NEW.seller_user_id IS DISTINCT FROM coalesce(last_sale.buyer_user_id,origin.customer_user_id)
      OR NEW.seller_wallet IS DISTINCT FROM coalesce(last_sale.buyer_wallet,origin.customer_wallet)
      OR NEW.owner_generation<>coalesce(last_sale.generation,0)
      OR NOT resale_active_customer(NEW.seller_user_id,NEW.seller_wallet)
      OR NEW.verified_block_number<greatest(latest_block,origin.receipt_block_number,origin.deployment_block_number)
      OR NEW.intent_nonce<>next_nonce
      OR origin.cap IS NULL OR NEW.price_minor>least(origin.cap,origin.face_value_minor)
      OR origin.cutoff IS NULL OR origin.opens IS NULL OR n<to_timestamp(origin.opens::double precision)
      OR NEW.expires_at>to_timestamp(origin.cutoff::double precision)
   THEN RAISE EXCEPTION 'Invalid seller, generation, price, block or resale window' USING ERRCODE='23514'; END IF;
   RETURN NEW;
 END IF;
 IF (to_jsonb(OLD)-'status') IS DISTINCT FROM (to_jsonb(NEW)-'status') THEN
   RAISE EXCEPTION 'Immutable listing terms' USING ERRCODE='23514';
 END IF;
 IF OLD.status='PENDING' AND NEW.status IN ('ACTIVE','FAILED') AND EXISTS (
   SELECT 1 FROM resale_transaction_attempts WHERE listing_uuid=OLD.id AND operation='LIST'
     AND status=CASE NEW.status WHEN 'ACTIVE' THEN 'CONFIRMED' ELSE 'REVERTED' END) THEN RETURN NEW; END IF;
 IF OLD.status='ACTIVE' AND NEW.status IN ('FILLED','CANCELLED') AND EXISTS (
   SELECT 1 FROM resale_transaction_attempts WHERE listing_uuid=OLD.id AND status='CONFIRMED'
     AND operation=CASE NEW.status WHEN 'FILLED' THEN 'BUY' ELSE 'CANCEL' END) THEN RETURN NEW; END IF;
 IF NEW.status='EXPIRED' AND (
   (OLD.status='PENDING' AND OLD.signature_deadline<=clock_timestamp()
      AND NOT EXISTS(SELECT 1 FROM resale_transaction_attempts WHERE listing_uuid=OLD.id))
   OR (OLD.status='ACTIVE' AND OLD.expires_at<=clock_timestamp()
      AND NOT EXISTS(SELECT 1 FROM resale_reservations WHERE listing_uuid=OLD.id AND status IN ('HELD','CAPTURED')))
 ) THEN RETURN NEW; END IF;
 RAISE EXCEPTION 'Listing transition lacks evidence' USING ERRCODE='23514';
END $$;
CREATE TRIGGER resale_listing_guard BEFORE INSERT OR UPDATE ON resale_listings
 FOR EACH ROW EXECUTE FUNCTION guard_resale_listing();

CREATE FUNCTION guard_resale_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE l resale_listings%ROWTYPE;
BEGIN
 IF TG_OP='INSERT' THEN
   SELECT * INTO l FROM resale_listings WHERE id=NEW.listing_uuid FOR UPDATE;
   NEW.created_at:=clock_timestamp();
   IF l.status IS DISTINCT FROM 'ACTIVE' OR NEW.status<>'HELD' OR NEW.expires_at>l.expires_at
      OR NOT resale_active_customer(NEW.actor_user_id,NEW.actor_wallet)
      OR NOT resale_active_customer(l.seller_user_id,l.seller_wallet)
      OR (NEW.kind='BUY' AND (NEW.actor_wallet=l.seller_wallet OR NEW.actor_user_id=l.seller_user_id))
      OR (NEW.kind='CANCEL' AND (NEW.actor_wallet<>l.seller_wallet OR NEW.actor_user_id<>l.seller_user_id))
   THEN RAISE EXCEPTION 'Inactive listing, invalid actor or deadline' USING ERRCODE='23514'; END IF;
   -- An unsigned unpaid hold may expire here. Captured holds need explicit reconciliation.
   UPDATE resale_reservations SET status='EXPIRED'
    WHERE listing_uuid=l.id AND status='HELD' AND expires_at<=NEW.created_at;
   RETURN NEW;
 END IF;
 IF (to_jsonb(OLD)-'status') IS DISTINCT FROM (to_jsonb(NEW)-'status') THEN
   RAISE EXCEPTION 'Immutable reservation terms' USING ERRCODE='23514';
 END IF;
 IF OLD.status='HELD' AND NEW.status='EXPIRED' AND OLD.expires_at<=clock_timestamp()
    AND NOT EXISTS(SELECT 1 FROM resale_mock_payments WHERE reservation_uuid=OLD.id) THEN RETURN NEW; END IF;
 IF OLD.status='HELD' AND NEW.status IN ('DECLINED','CAPTURED') AND EXISTS(
    SELECT 1 FROM resale_mock_payments WHERE reservation_uuid=OLD.id AND decision=NEW.status) THEN RETURN NEW; END IF;
 IF OLD.status='CAPTURED' AND NEW.status='COMPLETED' AND EXISTS(
    SELECT 1 FROM resale_transaction_attempts WHERE reservation_uuid=OLD.id AND status='CONFIRMED') THEN RETURN NEW; END IF;
 IF OLD.status='CAPTURED' AND NEW.status='REVERSED' AND EXISTS(
    SELECT 1 FROM resale_payment_reversals WHERE reservation_uuid=OLD.id) THEN RETURN NEW; END IF;
 RAISE EXCEPTION 'Reservation transition lacks evidence' USING ERRCODE='23514';
END $$;
CREATE TRIGGER resale_reservation_guard BEFORE INSERT OR UPDATE ON resale_reservations
 FOR EACH ROW EXECUTE FUNCTION guard_resale_reservation();

-- Always take the parent listing lock before locking its reservation.
CREATE FUNCTION resale_lock_hold(hold_id uuid) RETURNS resale_reservations LANGUAGE plpgsql AS $$
DECLARE r resale_reservations%ROWTYPE;
BEGIN
 PERFORM 1 FROM resale_listings WHERE id=(SELECT listing_uuid FROM resale_reservations WHERE id=hold_id) FOR UPDATE;
 SELECT * INTO r FROM resale_reservations WHERE id=hold_id FOR UPDATE;
 IF r.id IS NULL THEN RAISE EXCEPTION 'Unknown reservation' USING ERRCODE='23514'; END IF;
 RETURN r;
END $$;

CREATE FUNCTION guard_resale_checkout() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 r resale_reservations%ROWTYPE;
 l resale_listings%ROWTYPE;
 q resale_fee_quotes%ROWTYPE;
 sponsored bigint;
 creation_block bigint;
BEGIN
 r:=resale_lock_hold(NEW.reservation_uuid);
 SELECT * INTO STRICT l FROM resale_listings WHERE id=r.listing_uuid;
 NEW.created_at:=clock_timestamp();
 IF r.status<>'HELD' OR l.status<>'ACTIVE' OR r.expires_at<=NEW.created_at
    OR NOT resale_active_customer(r.actor_user_id,r.actor_wallet)
    OR NOT resale_active_customer(l.seller_user_id,l.seller_wallet)
 THEN RAISE EXCEPTION 'Live reservation and eligible parties required' USING ERRCODE='23514'; END IF;
 IF TG_TABLE_NAME='resale_orders' THEN
   IF r.kind<>'BUY' OR EXISTS(SELECT 1 FROM primary_orders WHERE order_hash=NEW.order_hash)
   THEN RAISE EXCEPTION 'Invalid resale order' USING ERRCODE='23514'; END IF;
 ELSIF TG_TABLE_NAME='resale_fee_quotes' THEN
   SELECT g.cost_minor,a.receipt_block_number INTO sponsored,creation_block
     FROM resale_transaction_attempts a JOIN platform_gas_ledger g ON g.attempt_uuid=a.id
    WHERE a.listing_uuid=l.id AND a.operation='LIST' AND a.status='CONFIRMED';
   IF sponsored IS NULL OR NEW.block_number<creation_block OR NEW.expires_at>r.expires_at
      OR (r.kind='BUY' AND (NEW.price_minor<>l.price_minor OR NEW.listing_allocation_minor>sponsored
          OR NOT EXISTS(SELECT 1 FROM resale_orders WHERE reservation_uuid=r.id)))
      OR (r.kind='CANCEL' AND (NEW.price_minor<>0 OR NEW.admin_minor<>0 OR NEW.listing_allocation_minor<>0))
   THEN RAISE EXCEPTION 'Invalid quote terms, hold or listing sponsorship' USING ERRCODE='23514'; END IF;
 ELSE
   SELECT * INTO q FROM resale_fee_quotes WHERE id=NEW.quote_uuid AND reservation_uuid=r.id;
   IF q.id IS NULL OR q.expires_at<=NEW.created_at THEN
     RAISE EXCEPTION 'Valid quote for this reservation required' USING ERRCODE='23514';
   END IF;
   IF TG_TABLE_NAME='resale_cancellations' THEN
     IF r.kind<>'CANCEL' OR NEW.intent_nonce<>l.intent_nonce+1 OR
        NEW.signature_deadline<=NEW.created_at OR NEW.signature_deadline>q.expires_at
     THEN RAISE EXCEPTION 'Invalid cancellation authorization' USING ERRCODE='23514'; END IF;
   ELSIF TG_TABLE_NAME='resale_mock_payments' THEN
     IF NEW.amount_minor<>q.total_minor OR (r.kind='CANCEL' AND NOT EXISTS(
       SELECT 1 FROM resale_cancellations WHERE reservation_uuid=r.id AND quote_uuid=q.id
         AND signature_deadline>NEW.created_at))
     THEN RAISE EXCEPTION 'Payment amount or cancellation authorization mismatch' USING ERRCODE='23514'; END IF;
   END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE FUNCTION apply_resale_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE resale_reservations SET status=NEW.decision WHERE id=NEW.reservation_uuid;
 RETURN NULL;
END $$;
CREATE TRIGGER resale_payment_result AFTER INSERT ON resale_mock_payments
 FOR EACH ROW EXECUTE FUNCTION apply_resale_payment();

CREATE FUNCTION guard_resale_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 l resale_listings%ROWTYPE;
 r resale_reservations%ROWTYPE;
 q resale_fee_quotes%ROWTYPE;
BEGIN
 SELECT * INTO l FROM resale_listings WHERE id=NEW.listing_uuid FOR UPDATE;
 IF l.id IS NULL OR NOT EXISTS(SELECT 1 FROM resale_marketplaces m WHERE m.id=l.marketplace_uuid
      AND m.deployment_id=NEW.deployment_id)
 THEN RAISE EXCEPTION 'Wrong listing deployment' USING ERRCODE='23514'; END IF;
 IF NEW.reservation_uuid IS NOT NULL THEN
   r:=resale_lock_hold(NEW.reservation_uuid);
   SELECT f.* INTO q FROM resale_mock_payments p JOIN resale_fee_quotes f ON f.id=p.quote_uuid
    WHERE p.reservation_uuid=r.id AND p.decision='CAPTURED';
   IF r.status<>'CAPTURED' OR r.listing_uuid<>l.id OR r.kind<>NEW.operation OR l.status<>'ACTIVE'
       OR q.id IS NULL OR q.eth_eur_minor<>NEW.eth_eur_minor
   THEN RAISE EXCEPTION 'Attempt requires its own captured operation' USING ERRCODE='23514'; END IF;
 ELSIF NEW.operation<>'LIST' OR l.status<>'PENDING' THEN
   RAISE EXCEPTION 'Only pending listings can be registered' USING ERRCODE='23514';
 END IF;
 IF TG_OP='INSERT' THEN
   NEW.created_at:=clock_timestamp();
   IF NEW.status<>'SIGNED' OR NOT resale_active_customer(l.seller_user_id,l.seller_wallet) OR
      (NEW.operation='LIST' AND NEW.created_at>=l.signature_deadline) OR
      (NEW.operation<>'LIST' AND (r.expires_at<=NEW.created_at OR NOT resale_active_customer(r.actor_user_id,r.actor_wallet))) OR
      (NEW.operation='CANCEL' AND NOT EXISTS(SELECT 1 FROM resale_cancellations
        WHERE reservation_uuid=r.id AND signature_deadline>NEW.created_at))
   THEN RAISE EXCEPTION 'Unauthorized, expired or pre-finalized attempt' USING ERRCODE='23514'; END IF;
 ELSE
   IF OLD.status<>'SIGNED' OR NEW.status NOT IN ('CONFIRMED','REVERTED') OR
      (to_jsonb(NEW)-ARRAY['status','receipt_block_number','receipt_block_hash','gas_used','effective_gas_price',
         'log_index','ticket_log_index','finished_at']) IS DISTINCT FROM
      (to_jsonb(OLD)-ARRAY['status','receipt_block_number','receipt_block_hash','gas_used','effective_gas_price',
         'log_index','ticket_log_index','finished_at']) OR
      NEW.receipt_block_number<=coalesce(q.block_number,l.verified_block_number)
   THEN RAISE EXCEPTION 'Immutable attempt or invalid receipt ordering' USING ERRCODE='23514'; END IF;
   IF NEW.status='CONFIRMED' THEN
     -- Serialize relisting against a change to the owner or token nonce.
     PERFORM 1 FROM primary_orders WHERE id=l.primary_order_uuid FOR UPDATE;
   END IF;
   NEW.finished_at:=clock_timestamp();
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER resale_attempt_guard BEFORE INSERT OR UPDATE ON resale_transaction_attempts
 FOR EACH ROW EXECUTE FUNCTION guard_resale_attempt();

-- One full mock reversal on verified revert, or after a deadline if nothing was ever signed.
CREATE FUNCTION guard_resale_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r resale_reservations%ROWTYPE; attempt_state text;
BEGIN
 r:=resale_lock_hold(NEW.reservation_uuid);
 SELECT status INTO attempt_state FROM resale_transaction_attempts WHERE reservation_uuid=r.id;
 NEW.reversed_at:=clock_timestamp();
 IF r.status='CAPTURED' AND (
   (NEW.reason='VERIFIED_REVERT' AND attempt_state='REVERTED') OR
   (NEW.reason='EXPIRED_BEFORE_SIGNING' AND attempt_state IS NULL AND (r.expires_at<=NEW.reversed_at OR
     EXISTS(SELECT 1 FROM resale_cancellations WHERE reservation_uuid=r.id AND signature_deadline<=NEW.reversed_at)))
 ) THEN RETURN NEW; END IF;
 RAISE EXCEPTION 'Cannot reverse an unresolved or ineligible payment' USING ERRCODE='23514';
END $$;
CREATE FUNCTION apply_resale_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE resale_reservations SET status='REVERSED' WHERE id=NEW.reservation_uuid;
 RETURN NULL;
END $$;
CREATE TRIGGER resale_reversal_guard BEFORE INSERT ON resale_payment_reversals
 FOR EACH ROW EXECUTE FUNCTION guard_resale_reversal();
CREATE TRIGGER resale_reversed AFTER INSERT ON resale_payment_reversals
 FOR EACH ROW EXECUTE FUNCTION apply_resale_reversal();

CREATE FUNCTION derive_resale_gas() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a resale_transaction_attempts%ROWTYPE;
BEGIN
 SELECT * INTO a FROM resale_transaction_attempts WHERE id=NEW.attempt_uuid;
 IF a.id IS NULL OR a.status='SIGNED' THEN
   RAISE EXCEPTION 'Gas posting requires a final receipt' USING ERRCODE='23514';
 END IF;
 NEW.actual_gas_wei:=a.gas_used::numeric*a.effective_gas_price;
 NEW.cost_minor:=resale_gas_minor(NEW.actual_gas_wei,a.eth_eur_minor,0);
 NEW.recovered_listing_minor:=0;
 IF a.operation='BUY' AND a.status='CONFIRMED' THEN
   SELECT q.listing_allocation_minor INTO STRICT NEW.recovered_listing_minor FROM resale_mock_payments p
     JOIN resale_fee_quotes q ON q.id=p.quote_uuid WHERE p.reservation_uuid=a.reservation_uuid;
 END IF;
 NEW.recorded_at:=clock_timestamp();
 RETURN NEW;
END $$;
CREATE TRIGGER resale_ledger_guard BEFORE INSERT ON platform_gas_ledger
 FOR EACH ROW EXECUTE FUNCTION derive_resale_gas();

-- Receipt, hold, listing, accounting and ownership projection commit or roll back together.
CREATE FUNCTION apply_resale_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO platform_gas_ledger(attempt_uuid) VALUES(NEW.id);
 IF NEW.operation='LIST' THEN
   UPDATE resale_listings SET status=CASE NEW.status WHEN 'CONFIRMED' THEN 'ACTIVE' ELSE 'FAILED' END
    WHERE id=NEW.listing_uuid;
 ELSIF NEW.status='REVERTED' THEN
   INSERT INTO resale_payment_reversals(reservation_uuid,reason) VALUES(NEW.reservation_uuid,'VERIFIED_REVERT');
 ELSE
   UPDATE resale_reservations SET status='COMPLETED' WHERE id=NEW.reservation_uuid;
   UPDATE resale_listings SET status=CASE NEW.operation WHEN 'BUY' THEN 'FILLED' ELSE 'CANCELLED' END
    WHERE id=NEW.listing_uuid;
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER resale_final_receipt AFTER UPDATE ON resale_transaction_attempts
 FOR EACH ROW EXECUTE FUNCTION apply_resale_receipt();

-- A worker may lose its connection after commit. Replaying the same verified evidence is safe.
CREATE FUNCTION finalize_resale_attempt(
 p_attempt uuid, p_hash text, p_outcome text, p_block bigint, p_block_hash text,
 p_gas_used bigint, p_effective_price bigint, p_market_log integer, p_ticket_log integer
) RETURNS text LANGUAGE plpgsql AS $$
DECLARE a resale_transaction_attempts%ROWTYPE;
BEGIN
 SELECT * INTO a FROM resale_transaction_attempts WHERE id=p_attempt FOR UPDATE;
 IF a.id IS NULL OR a.transaction_hash IS DISTINCT FROM p_hash OR
    p_outcome IS NULL OR p_outcome NOT IN ('CONFIRMED','REVERTED') THEN
   RAISE EXCEPTION 'Unknown attempt, mismatched transaction or invalid outcome' USING ERRCODE='23514';
 END IF;
 IF a.status<>'SIGNED' THEN
   IF ROW(a.status,a.receipt_block_number,a.receipt_block_hash::text,a.gas_used,a.effective_gas_price,
          a.log_index,a.ticket_log_index)
     IS DISTINCT FROM ROW(p_outcome,p_block,p_block_hash,p_gas_used,p_effective_price,p_market_log,p_ticket_log)
   THEN RAISE EXCEPTION 'Conflicting receipt evidence' USING ERRCODE='23514'; END IF;
   RETURN 'ALREADY_APPLIED';
 END IF;
 UPDATE resale_transaction_attempts SET status=p_outcome, receipt_block_number=p_block,
   receipt_block_hash=p_block_hash, gas_used=p_gas_used, effective_gas_price=p_effective_price,
   log_index=p_market_log, ticket_log_index=p_ticket_log WHERE id=p_attempt;
 RETURN 'APPLIED';
END $$;

-- Call for one listing at a time. Never abandon signed bytes on a timeout.
CREATE FUNCTION expire_resale_listing(target uuid) RETURNS text LANGUAGE plpgsql AS $$
DECLARE l resale_listings%ROWTYPE; r resale_reservations%ROWTYPE;
BEGIN
 SELECT * INTO STRICT l FROM resale_listings WHERE id=target FOR UPDATE;
 IF EXISTS(SELECT 1 FROM resale_transaction_attempts WHERE listing_uuid=target AND status='SIGNED')
 THEN RETURN 'RECONCILE'; END IF;
 SELECT * INTO r FROM resale_reservations WHERE listing_uuid=target AND status IN ('HELD','CAPTURED') FOR UPDATE;
 IF r.status='HELD' AND r.expires_at<=clock_timestamp() THEN
   UPDATE resale_reservations SET status='EXPIRED' WHERE id=r.id;
 ELSIF r.status='CAPTURED' AND (r.expires_at<=clock_timestamp() OR EXISTS(
   SELECT 1 FROM resale_cancellations WHERE reservation_uuid=r.id AND signature_deadline<=clock_timestamp())) THEN
   INSERT INTO resale_payment_reversals(reservation_uuid,reason) VALUES(r.id,'EXPIRED_BEFORE_SIGNING');
 END IF;
 IF (l.status='PENDING' AND l.signature_deadline<=clock_timestamp())
    OR (l.status='ACTIVE' AND l.expires_at<=clock_timestamp()) THEN
   UPDATE resale_listings SET status='EXPIRED' WHERE id=target;
   RETURN 'EXPIRED';
 END IF;
 RETURN l.status;
END $$;

DO $$
DECLARE t text;
BEGIN
 FOREACH t IN ARRAY ARRAY['resale_orders','resale_fee_quotes','resale_cancellations','resale_mock_payments'] LOOP
   EXECUTE format('CREATE TRIGGER resale_checkout_guard BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION guard_resale_checkout()',t);
 END LOOP;
 FOREACH t IN ARRAY ARRAY['resale_listings','resale_reservations','resale_orders','resale_fee_quotes',
   'resale_cancellations','resale_mock_payments','resale_payment_reversals','resale_transaction_attempts','platform_gas_ledger'] LOOP
   EXECUTE format('CREATE TRIGGER resale_no_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION resale_reject_change()',t);
   EXECUTE format('CREATE TRIGGER resale_retention BEFORE %s ON %I FOR EACH ROW EXECUTE FUNCTION resale_reject_change()',
     CASE WHEN t IN ('resale_listings','resale_reservations','resale_transaction_attempts') THEN 'DELETE' ELSE 'UPDATE OR DELETE' END,t);
 END LOOP;
END $$;
COMMIT;
