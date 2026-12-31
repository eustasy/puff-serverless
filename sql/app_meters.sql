CREATE TABLE public.app_meters (
    app_uuid STRING NOT NULL,
    metric STRING NOT NULL,
    label STRING NOT NULL,
    unit STRING NOT NULL,
    meter_type STRING NOT NULL,
    unit_cents DECIMAL NOT NULL,
    block_size DECIMAL NULL,
    block_cents INT NULL,
    trial_allowance DECIMAL NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP():::TIMESTAMP,
    CONSTRAINT app_meters_pkey PRIMARY KEY (app_uuid ASC, metric ASC),
    CONSTRAINT app_meters_app_uuid_fkey FOREIGN KEY (app_uuid) REFERENCES public.apps(app_uuid) ON DELETE CASCADE,
    CONSTRAINT app_meters_type_check CHECK (meter_type IN ('total', 'level')),
    CONSTRAINT app_meters_block_check CHECK ((block_size IS NULL) = (block_cents IS NULL))
) LOCALITY REGIONAL BY TABLE IN PRIMARY REGION;
