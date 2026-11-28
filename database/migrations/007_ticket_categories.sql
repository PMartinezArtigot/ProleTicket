BEGIN;

-- A row identifies one deployed contract; deployment_id groups the two variants
-- from the v2 manifest. All addresses/hashes are normalized by the importing API.
CREATE TABLE blockchain_deployments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    deployment_id UUID NOT NULL,
    contract_version SMALLINT NOT NULL CHECK (contract_version IN (1,2)),
    variant VARCHAR(10) NOT NULL CHECK (variant IN ('ERC721','ERC1155')),
    chain_id INTEGER NOT NULL CHECK (chain_id = 31337),
    contract_address VARCHAR(42) NOT NULL CHECK (contract_address ~ '^0x[0-9a-f]{40}$'),
    genesis_block_hash VARCHAR(66) NOT NULL CHECK (genesis_block_hash ~ '^0x[0-9a-f]{64}$'),
    deployment_block_hash VARCHAR(66) NOT NULL CHECK (deployment_block_hash ~ '^0x[0-9a-f]{64}$'),
    deployment_block_number BIGINT NOT NULL CHECK (deployment_block_number >= 0),
    deployment_tx_hash VARCHAR(66) NOT NULL CHECK (deployment_tx_hash ~ '^0x[0-9a-f]{64}$'),
    runtime_bytecode_hash VARCHAR(66) NOT NULL CHECK (runtime_bytecode_hash ~ '^0x[0-9a-f]{64}$'),
    administrator VARCHAR(42) NOT NULL CHECK (administrator ~ '^0x[0-9a-f]{40}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (deployment_id, variant),
    UNIQUE (chain_id, contract_address, genesis_block_hash, deployment_block_hash),
    UNIQUE (id, contract_version, variant, chain_id, contract_address, genesis_block_hash, deployment_block_hash)
);

-- Leave historical v1 rows and the existing uniqueness constraints unchanged.
ALTER TABLE events ADD COLUMN contract_version SMALLINT NOT NULL DEFAULT 1,
    ADD COLUMN deployment_uuid UUID,
    ADD COLUMN configuration_revision BIGINT NOT NULL DEFAULT 0 CHECK (configuration_revision >= 0),
    ADD CONSTRAINT events_version_check CHECK (contract_version IN (1,2) AND
        (contract_version = 1 OR deployment_uuid IS NOT NULL)),
    ADD CONSTRAINT events_deployment_fk FOREIGN KEY
        (deployment_uuid, contract_version, variant, chain_id, contract_address, genesis_block_hash, deployment_block_hash)
        REFERENCES blockchain_deployments
        (id, contract_version, variant, chain_id, contract_address, genesis_block_hash, deployment_block_hash);
CREATE INDEX events_deployment_idx ON events(deployment_uuid);

-- Keep config JSONB consistent with the new Solidity tuple; decimal strings
-- match the API convention. No wall-clock check: historical records stay valid.
CREATE FUNCTION valid_event_v2_config(c JSONB) RETURNS BOOLEAN
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
    keys TEXT[] := ARRAY['maxSupply','saleStartsAt','saleEndsAt','resaleEndsAt','admissionStartsAt','admissionEndsAt'];
    k TEXT;
BEGIN
    IF jsonb_typeof(c) <> 'object' OR c - keys <> '{}'::jsonb THEN RETURN FALSE; END IF;
    FOREACH k IN ARRAY keys LOOP
        IF NOT (c ? k) OR jsonb_typeof(c -> k) <> 'string'
           OR (c ->> k) !~ '^(0|[1-9][0-9]{0,15})$' THEN RETURN FALSE; END IF;
    END LOOP;
    RETURN (c->>'maxSupply')::bigint BETWEEN 1 AND 1000000
       AND (c->>'saleStartsAt')::bigint > 0
       AND (c->>'saleStartsAt')::bigint < (c->>'saleEndsAt')::bigint
       AND (c->>'saleEndsAt')::bigint <= (c->>'resaleEndsAt')::bigint
       AND (c->>'resaleEndsAt')::bigint <= (c->>'admissionStartsAt')::bigint
       AND (c->>'admissionStartsAt')::bigint < (c->>'admissionEndsAt')::bigint
       AND (c->>'admissionEndsAt')::bigint <= 4102444800;
END $$;
ALTER TABLE events ADD CONSTRAINT events_v2_config_check
    CHECK (contract_version = 1 OR valid_event_v2_config(config));

CREATE TABLE ticket_categories (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_uuid UUID NOT NULL REFERENCES events(id),
    name VARCHAR(100) NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
    description VARCHAR(1000) NOT NULL DEFAULT '',
    max_supply BIGINT NOT NULL CHECK (max_supply BETWEEN 1 AND 1000000),
    face_value_minor BIGINT NOT NULL CHECK (face_value_minor BETWEEN 1 AND 10000000),
    max_resale_price_minor BIGINT NOT NULL CHECK (max_resale_price_minor BETWEEN 0 AND face_value_minor),
    assigned_seating BOOLEAN NOT NULL,
    benefits_mask INTEGER NOT NULL DEFAULT 0 CHECK (benefits_mask BETWEEN 0 AND 63),
    -- Unscaled NUMERIC rejects fractions rather than rounding them.
    category_id NUMERIC CHECK (category_id = trunc(category_id) AND category_id > 0 AND category_id < 2::numeric ^ 256),
    creation_tx_hash VARCHAR(66) CHECK (creation_tx_hash ~ '^0x[0-9a-f]{64}$'),
    creation_block_number BIGINT CHECK (creation_block_number >= 0),
    creation_block_hash VARCHAR(66) CHECK (creation_block_hash ~ '^0x[0-9a-f]{64}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CHECK (num_nonnulls(category_id, creation_tx_hash, creation_block_number, creation_block_hash) IN (0,4)),
    UNIQUE (event_uuid, category_id),
    UNIQUE (event_uuid, creation_tx_hash),
    UNIQUE (event_uuid, id),
    UNIQUE (id, benefits_mask)
);
CREATE UNIQUE INDEX ticket_categories_name_idx ON ticket_categories(event_uuid, lower(btrim(name)));

CREATE TABLE event_sections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_uuid UUID NOT NULL REFERENCES events(id),
    code VARCHAR(40) NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,39}$'),
    name VARCHAR(100) NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
    UNIQUE (event_uuid, code),
    UNIQUE (event_uuid, id)
);

-- Optional public descriptions of the six supported entitlements. The mask is
-- authoritative; descriptions may only be attached to a bit that is present.
CREATE TABLE category_benefits (
    category_uuid UUID NOT NULL,
    benefits_mask INTEGER NOT NULL,
    benefit_bit INTEGER NOT NULL CHECK (benefit_bit IN (1,2,4,8,16,32)),
    description VARCHAR(500) NOT NULL DEFAULT '',
    PRIMARY KEY (category_uuid, benefit_bit),
    FOREIGN KEY (category_uuid, benefits_mask) REFERENCES ticket_categories(id, benefits_mask),
    CHECK ((benefits_mask & benefit_bit) = benefit_bit)
);

-- A batch is an immutable ordered set once sealed. Confirmation is separate.
CREATE TABLE seat_registration_batches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_uuid UUID NOT NULL,
    category_uuid UUID NOT NULL,
    sealed_at TIMESTAMPTZ,
    registration_tx_hash VARCHAR(66) CHECK (registration_tx_hash ~ '^0x[0-9a-f]{64}$'),
    registration_block_number BIGINT CHECK (registration_block_number >= 0),
    registration_block_hash VARCHAR(66) CHECK (registration_block_hash ~ '^0x[0-9a-f]{64}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (event_uuid, category_uuid) REFERENCES ticket_categories(event_uuid,id),
    UNIQUE (event_uuid, category_uuid, id),
    UNIQUE (event_uuid, registration_tx_hash),
    CHECK (num_nonnulls(registration_tx_hash,registration_block_number,registration_block_hash) IN (0,3)),
    CHECK (registration_tx_hash IS NULL OR sealed_at IS NOT NULL)
);

CREATE TABLE event_seats (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_uuid UUID NOT NULL,
    category_uuid UUID NOT NULL,
    section_uuid UUID NOT NULL,
    row_label VARCHAR(30) NOT NULL CHECK (row_label ~ '^[A-Z0-9][A-Z0-9_-]{0,29}$'),
    seat_label VARCHAR(30) NOT NULL CHECK (seat_label ~ '^[A-Z0-9][A-Z0-9_-]{0,29}$'),
    seat_key VARCHAR(66) NOT NULL CHECK (seat_key ~ '^0x[0-9a-f]{64}$' AND seat_key <> ('0x'||repeat('0',64))),
    wheelchair_accessible BOOLEAN NOT NULL DEFAULT FALSE,
    companion_seat BOOLEAN NOT NULL DEFAULT FALSE,
    batch_uuid UUID NOT NULL,
    batch_position SMALLINT NOT NULL CHECK (batch_position BETWEEN 1 AND 100),
    FOREIGN KEY (event_uuid, category_uuid) REFERENCES ticket_categories(event_uuid,id),
    FOREIGN KEY (event_uuid, section_uuid) REFERENCES event_sections(event_uuid,id),
    FOREIGN KEY (event_uuid, category_uuid, batch_uuid) REFERENCES seat_registration_batches(event_uuid,category_uuid,id),
    UNIQUE (event_uuid, section_uuid, row_label, seat_label),
    UNIQUE (event_uuid, seat_key),
    UNIQUE (batch_uuid,batch_position)
);
CREATE INDEX event_seats_category_idx ON event_seats(category_uuid);

-- Candidate hashes are not proof. Only the backend may verify chain evidence.
CREATE TABLE category_transaction_attempts (
    category_uuid UUID NOT NULL REFERENCES ticket_categories(id),
    tx_hash VARCHAR(66) NOT NULL CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
    status VARCHAR(12) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','CONFIRMED','REVERTED','REJECTED')),
    detail VARCHAR(300),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    checked_at TIMESTAMPTZ,
    PRIMARY KEY (category_uuid,tx_hash)
);
CREATE TABLE seat_registration_attempts (
    batch_uuid UUID NOT NULL REFERENCES seat_registration_batches(id),
    tx_hash VARCHAR(66) NOT NULL CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
    status VARCHAR(12) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','CONFIRMED','REVERTED','REJECTED')),
    detail VARCHAR(300),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    checked_at TIMESTAMPTZ,
    PRIMARY KEY (batch_uuid,tx_hash)
);

-- Serialize configuration mutations through a write to the parent event.
-- At stronger isolation levels a conflicting transaction can be retried.
CREATE FUNCTION lock_v2_event_configuration(p_event UUID) RETURNS VOID
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE events SET configuration_revision = configuration_revision + 1
    WHERE id = p_event AND contract_version = 2 AND event_id IS NOT NULL AND publication_tx_hash IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'Requires a confirmed, unpublished v2 event' USING ERRCODE='23514'; END IF;
END $$;

CREATE FUNCTION guard_v2_event_update() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.contract_version IS DISTINCT FROM OLD.contract_version THEN
        RAISE EXCEPTION 'Event contract version is immutable' USING ERRCODE='23514';
    END IF;
    IF OLD.contract_version = 1 THEN RETURN NEW; END IF;
    IF ROW(NEW.id,NEW.organizer_user_id,NEW.organizer_wallet,NEW.variant,NEW.chain_id,NEW.contract_address,NEW.genesis_block_hash,NEW.deployment_block_hash,NEW.deployment_uuid,NEW.config,NEW.creation_data)
       IS DISTINCT FROM ROW(OLD.id,OLD.organizer_user_id,OLD.organizer_wallet,OLD.variant,OLD.chain_id,OLD.contract_address,OLD.genesis_block_hash,OLD.deployment_block_hash,OLD.deployment_uuid,OLD.config,OLD.creation_data) THEN
        RAISE EXCEPTION 'v2 event identity and creation intent are immutable' USING ERRCODE='23514';
    END IF;
    IF OLD.event_id IS NOT NULL AND ROW(NEW.event_id,NEW.creation_tx_hash,NEW.creation_block_number,NEW.creation_block_hash)
       IS DISTINCT FROM ROW(OLD.event_id,OLD.creation_tx_hash,OLD.creation_block_number,OLD.creation_block_hash) THEN
        RAISE EXCEPTION 'Creation evidence is immutable' USING ERRCODE='23514';
    END IF;
    IF OLD.publication_tx_hash IS NOT NULL AND ROW(NEW.publication_tx_hash,NEW.publication_block_number,NEW.publication_block_hash)
       IS DISTINCT FROM ROW(OLD.publication_tx_hash,OLD.publication_block_number,OLD.publication_block_hash) THEN
        RAISE EXCEPTION 'Publication evidence is immutable' USING ERRCODE='23514';
    END IF;
    IF OLD.publication_tx_hash IS NULL AND NEW.publication_tx_hash IS NOT NULL THEN
        IF NOT EXISTS (SELECT 1 FROM ticket_categories WHERE event_uuid=OLD.id)
           OR EXISTS (SELECT 1 FROM ticket_categories c WHERE c.event_uuid=OLD.id AND
            (c.category_id IS NULL OR (c.assigned_seating AND c.max_supply <> (
                SELECT count(*) FROM event_seats s JOIN seat_registration_batches b ON b.id=s.batch_uuid
                WHERE s.category_uuid=c.id AND b.registration_tx_hash IS NOT NULL)))) THEN
            RAISE EXCEPTION 'Category and seating evidence incomplete' USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER events_v2_update_guard BEFORE UPDATE ON events FOR EACH ROW EXECUTE FUNCTION guard_v2_event_update();
-- v2 rows start as creation intents, not pre-confirmed events.
CREATE FUNCTION guard_v2_event_insert() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.contract_version=2 AND NEW.event_id IS NOT NULL THEN
        RAISE EXCEPTION 'Insert v2 event as an unconfirmed intent' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER events_v2_insert_guard BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION guard_v2_event_insert();

CREATE FUNCTION guard_ticket_category() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE capacity BIGINT; reserved BIGINT;
BEGIN
    IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Category configuration is append-only' USING ERRCODE='23514'; END IF;
    PERFORM lock_v2_event_configuration(NEW.event_uuid);
    IF TG_OP='INSERT' THEN
        IF NEW.category_id IS NOT NULL THEN RAISE EXCEPTION 'Insert category as an unconfirmed intent' USING ERRCODE='23514'; END IF;
        SELECT (config->>'maxSupply')::bigint INTO capacity FROM events WHERE id=NEW.event_uuid;
        SELECT coalesce(sum(max_supply),0) INTO reserved FROM ticket_categories WHERE event_uuid=NEW.event_uuid;
        IF reserved + NEW.max_supply > capacity THEN RAISE EXCEPTION 'Category capacity exceeds event capacity' USING ERRCODE='23514'; END IF;
    ELSE
        IF ROW(NEW.id,NEW.event_uuid,NEW.name,NEW.description,NEW.max_supply,NEW.face_value_minor,NEW.max_resale_price_minor,NEW.assigned_seating,NEW.benefits_mask,NEW.created_at)
            IS DISTINCT FROM ROW(OLD.id,OLD.event_uuid,OLD.name,OLD.description,OLD.max_supply,OLD.face_value_minor,OLD.max_resale_price_minor,OLD.assigned_seating,OLD.benefits_mask,OLD.created_at)
            OR OLD.category_id IS NOT NULL THEN
            RAISE EXCEPTION 'Category policy and confirmed evidence are immutable' USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER ticket_category_guard BEFORE INSERT OR UPDATE OR DELETE ON ticket_categories FOR EACH ROW EXECUTE FUNCTION guard_ticket_category();

CREATE FUNCTION guard_event_section() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'Section configuration is append-only' USING ERRCODE='23514'; END IF;
    PERFORM lock_v2_event_configuration(NEW.event_uuid); RETURN NEW;
END $$;
CREATE TRIGGER event_section_guard BEFORE INSERT OR UPDATE OR DELETE ON event_sections FOR EACH ROW EXECUTE FUNCTION guard_event_section();

CREATE FUNCTION guard_category_benefit() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE eid UUID;
BEGIN
    IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'Benefit descriptions are append-only' USING ERRCODE='23514'; END IF;
    SELECT event_uuid INTO eid FROM ticket_categories WHERE id=NEW.category_uuid;
    PERFORM lock_v2_event_configuration(eid); RETURN NEW;
END $$;
CREATE TRIGGER category_benefit_guard BEFORE INSERT OR UPDATE OR DELETE ON category_benefits FOR EACH ROW EXECUTE FUNCTION guard_category_benefit();

CREATE FUNCTION guard_seat_batch() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE c ticket_categories%ROWTYPE;
BEGIN
    IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Seat batches are append-only' USING ERRCODE='23514'; END IF;
    PERFORM lock_v2_event_configuration(NEW.event_uuid);
    SELECT * INTO c FROM ticket_categories WHERE id=NEW.category_uuid AND event_uuid=NEW.event_uuid;
    IF NOT FOUND OR NOT c.assigned_seating OR c.category_id IS NULL THEN
        RAISE EXCEPTION 'Seat batches require a confirmed assigned-seating category' USING ERRCODE='23514';
    END IF;
    IF TG_OP='INSERT' THEN
        IF NEW.sealed_at IS NOT NULL OR NEW.registration_tx_hash IS NOT NULL THEN RAISE EXCEPTION 'Start with an open batch' USING ERRCODE='23514'; END IF;
    ELSE
        IF ROW(NEW.id,NEW.event_uuid,NEW.category_uuid,NEW.created_at) IS DISTINCT FROM ROW(OLD.id,OLD.event_uuid,OLD.category_uuid,OLD.created_at)
           OR OLD.registration_tx_hash IS NOT NULL OR (OLD.sealed_at IS NOT NULL AND NEW.sealed_at IS DISTINCT FROM OLD.sealed_at)
           OR (OLD.sealed_at IS NULL AND NEW.registration_tx_hash IS NOT NULL) THEN
            RAISE EXCEPTION 'Batch identity, seal and confirmed evidence are immutable; seal before confirming' USING ERRCODE='23514';
        END IF;
        IF NEW.sealed_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM event_seats WHERE batch_uuid=NEW.id) THEN
            RAISE EXCEPTION 'Cannot seal an empty batch' USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER seat_batch_guard BEFORE INSERT OR UPDATE OR DELETE ON seat_registration_batches FOR EACH ROW EXECUTE FUNCTION guard_seat_batch();

CREATE FUNCTION guard_event_seat() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE c ticket_categories%ROWTYPE; b seat_registration_batches%ROWTYPE;
BEGIN
    IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'Seat inventory is append-only' USING ERRCODE='23514'; END IF;
    PERFORM lock_v2_event_configuration(NEW.event_uuid);
    SELECT * INTO c FROM ticket_categories WHERE id=NEW.category_uuid AND event_uuid=NEW.event_uuid;
    IF NOT FOUND OR NOT c.assigned_seating OR c.category_id IS NULL THEN
        RAISE EXCEPTION 'Seat requires confirmed assigned-seating category' USING ERRCODE='23514';
    END IF;
    SELECT * INTO b FROM seat_registration_batches WHERE id=NEW.batch_uuid AND event_uuid=NEW.event_uuid AND category_uuid=NEW.category_uuid;
    IF NOT FOUND OR b.sealed_at IS NOT NULL THEN RAISE EXCEPTION 'Seat requires an open batch' USING ERRCODE='23514'; END IF;
    IF (SELECT count(*) FROM event_seats WHERE category_uuid=NEW.category_uuid) >= c.max_supply THEN
        RAISE EXCEPTION 'Seat inventory exceeds category capacity' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER event_seat_guard BEFORE INSERT OR UPDATE OR DELETE ON event_seats FOR EACH ROW EXECUTE FUNCTION guard_event_seat();

CREATE FUNCTION guard_category_attempt() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status='CONFIRMED' AND NOT EXISTS (SELECT 1 FROM ticket_categories WHERE id=NEW.category_uuid AND creation_tx_hash=NEW.tx_hash) THEN
        RAISE EXCEPTION 'Confirmed attempt requires matching category evidence' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER category_attempt_guard BEFORE INSERT OR UPDATE ON category_transaction_attempts FOR EACH ROW EXECUTE FUNCTION guard_category_attempt();
CREATE FUNCTION guard_seat_attempt() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM seat_registration_batches WHERE id=NEW.batch_uuid AND sealed_at IS NOT NULL
        AND (NEW.status <> 'CONFIRMED' OR registration_tx_hash=NEW.tx_hash)) THEN
        RAISE EXCEPTION 'Seat attempt requires sealed batch and matching evidence if confirmed' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER seat_attempt_guard BEFORE INSERT OR UPDATE ON seat_registration_attempts FOR EACH ROW EXECUTE FUNCTION guard_seat_attempt();

-- These views describe database evidence, not live blockchain state or availability.
CREATE VIEW ticket_category_inventory AS
SELECT c.*, (c.category_id IS NOT NULL) AS creation_confirmed,
    (SELECT count(*) FROM event_seats s WHERE s.category_uuid=c.id) AS configured_seats,
    (SELECT count(*) FROM event_seats s JOIN seat_registration_batches b ON b.id=s.batch_uuid
        WHERE s.category_uuid=c.id AND b.registration_tx_hash IS NOT NULL) AS confirmed_seats
FROM ticket_categories c;
CREATE VIEW event_seat_inventory AS
SELECT s.*, sec.code AS section_code, sec.name AS section_name,
    (b.registration_tx_hash IS NOT NULL) AS registration_confirmed,
    b.registration_tx_hash, b.registration_block_number, b.registration_block_hash
FROM event_seats s JOIN event_sections sec ON sec.id=s.section_uuid
JOIN seat_registration_batches b ON b.id=s.batch_uuid;
COMMIT;
