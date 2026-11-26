BEGIN;

CREATE TABLE admin_audit (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    actor_user_id UUID NOT NULL REFERENCES users(id),
    actor_wallet VARCHAR(42) NOT NULL,
    actor_chain_id INTEGER NOT NULL CHECK (actor_chain_id IN (31337, 421614)),
    target_user_id UUID NOT NULL REFERENCES users(id),
    action VARCHAR(20) NOT NULL CHECK (action IN ('GRANT_ROLE', 'REVOKE_ROLE')),
    role_name VARCHAR(30) NOT NULL REFERENCES roles(name),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_admin_audit_target ON admin_audit(target_user_id, id DESC);
CREATE INDEX idx_admin_audit_actor ON admin_audit(actor_user_id, id DESC);

COMMIT;
