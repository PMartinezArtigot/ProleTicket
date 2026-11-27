BEGIN;

-- Invalidate authentication challenges issued
-- before an account status change.
ALTER TABLE users
    ADD COLUMN auth_valid_after TIMESTAMPTZ;

-- Extend the supported administrative actions.
ALTER TABLE admin_audit
    DROP CONSTRAINT admin_audit_action_check;

ALTER TABLE admin_audit
    ADD CONSTRAINT admin_audit_action_check
    CHECK (
        action IN (
            'GRANT_ROLE',
            'REVOKE_ROLE',
            'SUSPEND_USER',
            'REACTIVATE_USER'
        )
    );

-- Account status changes do not affect a specific role.
ALTER TABLE admin_audit
    ALTER COLUMN role_name DROP NOT NULL;

-- Record the reason behind an account status change.
ALTER TABLE admin_audit
    ADD COLUMN reason VARCHAR(500);

-- Enforce the correct structure for each audit action.
ALTER TABLE admin_audit
    ADD CONSTRAINT admin_audit_action_details_check
    CHECK (
        (
            action IN ('GRANT_ROLE', 'REVOKE_ROLE')
            AND role_name IS NOT NULL
            AND reason IS NULL
        )
        OR
        (
            action IN ('SUSPEND_USER', 'REACTIVATE_USER')
            AND role_name IS NULL
            AND reason IS NOT NULL
            AND CHAR_LENGTH(BTRIM(reason))
                BETWEEN 1 AND 500
        )
    );

COMMIT;
