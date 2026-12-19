-- Only for the disposable test schema created by resaleTracking.live.test.ts.
-- Minimal pre-010 shapes. All subsequent tables and triggers come from the real migrations.
DO $$ BEGIN
 IF current_schema() !~ '^pt_resale_test_[a-f0-9]{32}$' OR current_schema() IS NULL THEN
   RAISE EXCEPTION 'Isolated resale test schema required';
 END IF;
CREATE TABLE users(id uuid PRIMARY KEY,status text);
CREATE TABLE wallet_links(user_id uuid REFERENCES users(id),address varchar(42) UNIQUE);
CREATE TABLE user_roles(user_id uuid REFERENCES users(id),role_name text);
CREATE TABLE blockchain_deployments(
 id uuid PRIMARY KEY,contract_version smallint,variant varchar(10),chain_id int,
 contract_address varchar(42),genesis_block_hash varchar(66),deployment_block_hash varchar(66),
 UNIQUE(id,contract_version,variant,chain_id,contract_address,genesis_block_hash,deployment_block_hash)
);
CREATE TABLE events (
 id uuid PRIMARY KEY,contract_version smallint,publication_tx_hash varchar(66),deployment_uuid uuid,
 event_id numeric,config jsonb
);
CREATE TABLE ticket_categories (
 id uuid PRIMARY KEY,event_uuid uuid,category_id numeric,face_value_minor bigint,
 max_resale_price_minor bigint,assigned_seating boolean,UNIQUE(event_uuid,id)
);
CREATE TABLE event_seats(id uuid PRIMARY KEY);
CREATE TABLE event_seat_inventory(
 id uuid,event_uuid uuid,category_uuid uuid,seat_key varchar(66),registration_confirmed boolean
);
END $$;
