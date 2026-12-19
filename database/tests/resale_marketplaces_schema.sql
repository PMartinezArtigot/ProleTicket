-- Run after migration 015 and registry sync. All attempted writes roll back.
BEGIN;
DO $$
DECLARE
    original resale_marketplaces%ROWTYPE;
    proposed resale_marketplaces%ROWTYPE;
    pass ticket_deployments%ROWTYPE;
BEGIN
    SELECT r.* INTO original FROM resale_marketplaces r
    WHERE EXISTS (SELECT 1 FROM resale_marketplaces s WHERE s.deployment_id=r.deployment_id AND s.variant<>r.variant)
    ORDER BY r.created_at DESC LIMIT 1;
    IF NOT FOUND THEN RAISE EXCEPTION 'Import both marketplace deployments first'; END IF;
    SELECT * INTO STRICT pass FROM ticket_deployments WHERE id=original.ticket_deployment_uuid;
    BEGIN
        UPDATE resale_marketplaces SET deployment_key=deployment_key WHERE id=original.id;
        RAISE EXCEPTION 'Unexpected update';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
        DELETE FROM resale_marketplaces WHERE id=original.id;
        RAISE EXCEPTION 'Unexpected delete';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='resale_marketplaces'::regclass
        AND tgname='resale_marketplaces_no_truncate' AND tgenabled='O' AND (tgtype & 32)=32)
    THEN RAISE EXCEPTION 'Missing truncate protection'; END IF;

    proposed := original;
    proposed.id := gen_random_uuid();
    proposed.deployment_id := gen_random_uuid();
    proposed.deployment_key := '0x'||repeat('e',64);
    proposed.deployment_block_hash := '0x'||repeat('d',64);
    BEGIN
        INSERT INTO resale_marketplaces SELECT (proposed).*;
        RAISE EXCEPTION 'Second marketplace for same ticket pass accepted';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    -- The composite foreign key is checked for the expected parent and width.
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='resale_marketplaces'::regclass
        AND confrelid='ticket_deployments'::regclass AND contype='f' AND cardinality(conkey)=7)
    THEN RAISE EXCEPTION 'Missing ticket deployment identity constraint'; END IF;
    proposed.ticket_deployment_uuid := gen_random_uuid();
    BEGIN
        INSERT INTO resale_marketplaces SELECT (proposed).*;
        RAISE EXCEPTION 'Nonexistent ticket pass accepted';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
    proposed.deployment_key := '0x'||repeat('0',64);
    BEGIN
        INSERT INTO resale_marketplaces SELECT (proposed).*;
        RAISE EXCEPTION 'Zero key accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    IF pass.variant<>original.variant OR pass.deployment_id<>original.ticket_deployment_id
       OR pass.deployment_block_number>=original.deployment_block_number THEN
        RAISE EXCEPTION 'Ticket and marketplace evidence disagree';
    END IF;
    RAISE NOTICE 'Marketplace deployment schema assertions passed';
END $$;
ROLLBACK;
