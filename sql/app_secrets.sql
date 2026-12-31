-- Client secrets for registered apps. An app may hold several live secrets at
-- once, so a new one can be rolled out before the old one is expired or
-- revoked. Only the salted hash is stored; `secret_algo` records how it was
-- hashed. A NULL `secret_expires_at` means the secret does not expire.
CREATE TABLE public.app_secrets (
    app_secret_uuid STRING NOT NULL,
    app_uuid STRING NOT NULL,
    secret_name STRING NOT NULL,
    secret_value STRING NOT NULL,
    secret_algo STRING NOT NULL,
    secret_created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP():::TIMESTAMP,
    secret_last_used TIMESTAMP NULL,
    secret_expires_at TIMESTAMP NULL,
    CONSTRAINT app_secrets_pkey PRIMARY KEY (app_secret_uuid ASC),
    CONSTRAINT app_secrets_app_uuid_fkey FOREIGN KEY (app_uuid) REFERENCES public.apps(app_uuid) ON DELETE CASCADE,
    INDEX idx_app_secrets_app_uuid (app_uuid ASC)
) LOCALITY REGIONAL BY TABLE IN PRIMARY REGION;
