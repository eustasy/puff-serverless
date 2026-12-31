CREATE TABLE public.app_seat_usage (
    org_uuid STRING NOT NULL,
    app_uuid STRING NOT NULL,
    usage_month DATE NOT NULL,
    user_uuid STRING NOT NULL,
    tier STRING NOT NULL,
    CONSTRAINT app_seat_usage_pkey PRIMARY KEY (org_uuid ASC, app_uuid ASC, usage_month ASC, user_uuid ASC),
    CONSTRAINT app_seat_usage_org_uuid_fkey FOREIGN KEY (org_uuid) REFERENCES public.organisations(org_uuid) ON DELETE CASCADE,
    CONSTRAINT app_seat_usage_app_uuid_fkey FOREIGN KEY (app_uuid) REFERENCES public.apps(app_uuid) ON DELETE CASCADE,
    CONSTRAINT app_seat_usage_user_uuid_fkey FOREIGN KEY (user_uuid) REFERENCES public.users(user_uuid) ON DELETE CASCADE,
    CONSTRAINT app_seat_usage_month_check CHECK (extract(day FROM usage_month) = 1),
    INDEX idx_app_seat_usage_user_uuid (user_uuid ASC)
) LOCALITY REGIONAL BY TABLE IN PRIMARY REGION;
