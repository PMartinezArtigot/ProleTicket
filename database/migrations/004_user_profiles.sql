
BEGIN;

ALTER TABLE users
    ADD COLUMN display_name VARCHAR(80),
    ADD COLUMN email VARCHAR(254),
    ADD COLUMN preferred_locale VARCHAR(10)
        NOT NULL DEFAULT 'en-GB',
    ADD COLUMN profile_updated_at TIMESTAMPTZ;

ALTER TABLE users
    ADD CONSTRAINT users_display_name_check
    CHECK (
        display_name IS NULL
        OR CHAR_LENGTH(BTRIM(display_name))
            BETWEEN 1 AND 80
    );

ALTER TABLE users
    ADD CONSTRAINT users_email_check
    CHECK (
        email IS NULL
        OR CHAR_LENGTH(BTRIM(email))
            BETWEEN 1 AND 254
    );

ALTER TABLE users
    ADD CONSTRAINT users_preferred_locale_check
    CHECK (
        preferred_locale IN (
            'en-GB',
            'es-ES',
            'ca-ES'
        )
    );

COMMIT;
