-- Run after migration 005. All fixtures and queue changes roll back.
BEGIN;
DO $$
DECLARE
    uid UUID;
    wallet TEXT := '0x' || replace(gen_random_uuid()::text, '-', '') || '12345678';
    initial_version BIGINT;
BEGIN
    INSERT INTO users DEFAULT VALUES RETURNING id INTO uid;
    INSERT INTO wallet_links(address, user_id) VALUES (wallet, uid);
    INSERT INTO user_roles(user_id, role_name) VALUES (uid, 'CUSTOMER');

    IF (SELECT count(*) FROM organizer_role_sync_desired WHERE wallet_address = wallet AND NOT desired_authorized) <> 2 THEN
        RAISE EXCEPTION 'Registration did not create two denied jobs';
    END IF;
    SELECT version INTO initial_version FROM organizer_role_sync WHERE wallet_address = wallet AND variant = 'ERC721';

    INSERT INTO user_roles(user_id, role_name) VALUES (uid, 'ADMINISTRATOR');
    IF (SELECT version FROM organizer_role_sync WHERE wallet_address = wallet AND variant = 'ERC721') <> initial_version THEN
        RAISE EXCEPTION 'Unrelated role enqueued organizer sync';
    END IF;

    INSERT INTO user_roles(user_id, role_name) VALUES (uid, 'ORGANIZER');
    IF (SELECT count(*) FROM organizer_role_sync_desired WHERE wallet_address = wallet AND desired_authorized AND status = 'PENDING') <> 2 THEN
        RAISE EXCEPTION 'Organizer grant not queued';
    END IF;

    UPDATE users SET status = 'SUSPENDED' WHERE id = uid;
    IF (SELECT count(*) FROM organizer_role_sync_desired WHERE wallet_address = wallet AND NOT desired_authorized) <> 2 THEN
        RAISE EXCEPTION 'Suspension did not deny desired permission';
    END IF;

    UPDATE users SET status = 'ACTIVE' WHERE id = uid;
    IF (SELECT count(*) FROM organizer_role_sync_desired WHERE wallet_address = wallet AND desired_authorized) <> 2 THEN
        RAISE EXCEPTION 'Reactivation did not restore desired permission';
    END IF;

    SELECT version INTO initial_version FROM organizer_role_sync WHERE wallet_address = wallet AND variant = 'ERC721';
    BEGIN
        DELETE FROM user_roles WHERE user_id = uid AND role_name = 'ORGANIZER';
        RAISE EXCEPTION USING ERRCODE = 'P1234', MESSAGE = 'Intentional rollback';
    EXCEPTION WHEN SQLSTATE 'P1234' THEN
        NULL;
    END;
    IF (SELECT version FROM organizer_role_sync WHERE wallet_address = wallet AND variant = 'ERC721') <> initial_version OR
       (SELECT count(*) FROM organizer_role_sync_desired WHERE wallet_address = wallet AND desired_authorized) <> 2 THEN
        RAISE EXCEPTION 'Queue was not rolled back with SQL role change';
    END IF;

    DELETE FROM user_roles WHERE user_id = uid AND role_name = 'ORGANIZER';
    IF (SELECT count(*) FROM organizer_role_sync_desired WHERE wallet_address = wallet AND NOT desired_authorized) <> 2 THEN
        RAISE EXCEPTION 'Role revocation not queued';
    END IF;

    INSERT INTO user_roles(user_id, role_name) VALUES (uid, 'ORGANIZER');
    DELETE FROM wallet_links WHERE address = wallet;
    IF (SELECT count(*) FROM organizer_role_sync_desired WHERE wallet_address = wallet AND NOT desired_authorized) <> 2 THEN
        RAISE EXCEPTION 'Unlinked wallet not queued for revocation';
    END IF;
    RAISE NOTICE 'Role synchronization queue assertions passed';
END $$;
ROLLBACK;
