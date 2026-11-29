-- Run after ticket-deployments:sync. No persistent modifications.
BEGIN;
DO $$
DECLARE t ticket_deployments%ROWTYPE;
BEGIN
    SELECT * INTO t FROM ticket_deployments LIMIT 1;
    IF NOT FOUND THEN RAISE EXCEPTION 'Import ticket deployments first'; END IF;
    BEGIN
        UPDATE ticket_deployments SET administrator=administrator WHERE id=t.id;
        RAISE EXCEPTION 'Mutation accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
        DELETE FROM ticket_deployments WHERE id=t.id;
        RAISE EXCEPTION 'Deletion accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
        t.id := gen_random_uuid(); t.deployment_id := gen_random_uuid();
        INSERT INTO ticket_deployments SELECT (t).*;
        RAISE EXCEPTION 'Second ticket contract for manager accepted';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    BEGIN
        t.id := gen_random_uuid(); t.deployment_id := gen_random_uuid();
        t.manager_deployment_uuid := gen_random_uuid();
        t.contract_address := '0x'||repeat('e',40);
        t.deployment_tx_hash := '0x'||repeat('f',64);
        INSERT INTO ticket_deployments SELECT (t).*;
        RAISE EXCEPTION 'Unregistered manager accepted';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
    RAISE NOTICE 'Ticket deployment schema assertions passed';
END $$;
ROLLBACK;
