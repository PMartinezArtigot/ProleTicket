
BEGIN;

CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CHECK (status IN ('ACTIVE', 'SUSPENDED'))
);

CREATE TABLE wallet_links (
    address VARCHAR(42) PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CHECK (address ~ '^0x[0-9a-f]{40}$')
);

CREATE TABLE roles (
    name VARCHAR(30) PRIMARY KEY,
    description TEXT NOT NULL
);

CREATE TABLE user_roles (
    user_id UUID NOT NULL REFERENCES users(id),
    role_name VARCHAR(30) NOT NULL REFERENCES roles(name),

    PRIMARY KEY (user_id, role_name)
);

CREATE TABLE auth_nonces (
    challenge_hash CHAR(64) PRIMARY KEY,
    nonce VARCHAR(64) NOT NULL UNIQUE,
    wallet_address VARCHAR(42) NOT NULL,
    chain_id INTEGER NOT NULL,
    message TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,

    CHECK (chain_id IN (31337, 421614))
);

CREATE TABLE sessions (
    token_hash CHAR(64) PRIMARY KEY,
    wallet_address VARCHAR(42) NOT NULL
        REFERENCES wallet_links(address),
    chain_id INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_wallet_links_user
    ON wallet_links(user_id);

CREATE INDEX idx_auth_nonces_expiry
    ON auth_nonces(expires_at);

CREATE INDEX idx_sessions_expiry
    ON sessions(expires_at);

INSERT INTO roles (name, description)
VALUES
    ('CUSTOMER', 'Authenticated ticket customer'),
    ('ORGANIZER', 'Authorized event organizer'),
    ('VENUE_STAFF', 'Authorized venue staff'),
    ('ADMINISTRATOR', 'Platform administrator');

COMMIT;
