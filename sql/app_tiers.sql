CREATE TABLE public.app_tiers (
    app_uuid STRING NOT NULL,
    tier STRING NOT NULL,
    label STRING NOT NULL,
    kind STRING NOT NULL,
    default_pool INT NULL,
    CONSTRAINT app_tiers_pkey PRIMARY KEY (app_uuid ASC, tier ASC),
    CONSTRAINT app_tiers_app_uuid_fkey FOREIGN KEY (app_uuid) REFERENCES public.apps(app_uuid) ON DELETE CASCADE,
    CONSTRAINT app_tiers_kind_check CHECK (kind IN ('seat', 'floating', 'usage')),
    CONSTRAINT app_tiers_pool_check CHECK ((kind = 'floating') = (default_pool IS NOT NULL))
) LOCALITY REGIONAL BY TABLE IN PRIMARY REGION;
