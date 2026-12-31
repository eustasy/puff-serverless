CREATE TABLE public.app_pools (
    org_uuid STRING NOT NULL,
    app_uuid STRING NOT NULL,
    tier STRING NOT NULL,
    pool_size INT NOT NULL,
    CONSTRAINT app_pools_pkey PRIMARY KEY (org_uuid ASC, app_uuid ASC, tier ASC),
    CONSTRAINT app_pools_org_uuid_fkey FOREIGN KEY (org_uuid) REFERENCES public.organisations(org_uuid) ON DELETE CASCADE,
    CONSTRAINT app_pools_app_uuid_fkey FOREIGN KEY (app_uuid) REFERENCES public.apps(app_uuid) ON DELETE CASCADE,
    CONSTRAINT app_pools_size_check CHECK (pool_size >= 1)
) LOCALITY REGIONAL BY TABLE IN PRIMARY REGION;
