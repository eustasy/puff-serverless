CREATE TABLE public.app_budgets (
    org_uuid STRING NOT NULL,
    app_uuid STRING NOT NULL,
    budget_month DATE NOT NULL,
    warn_cents INT NULL,
    limit_cents INT NULL,
    warned_at TIMESTAMP NULL,
    limit_reached_at TIMESTAMP NULL,
    CONSTRAINT app_budgets_pkey PRIMARY KEY (org_uuid ASC, app_uuid ASC, budget_month ASC),
    CONSTRAINT app_budgets_org_uuid_fkey FOREIGN KEY (org_uuid) REFERENCES public.organisations(org_uuid) ON DELETE CASCADE,
    CONSTRAINT app_budgets_app_uuid_fkey FOREIGN KEY (app_uuid) REFERENCES public.apps(app_uuid) ON DELETE CASCADE,
    CONSTRAINT app_budgets_month_check CHECK (extract(day FROM budget_month) = 1),
    CONSTRAINT app_budgets_warn_check CHECK (warn_cents > 0),
    CONSTRAINT app_budgets_limit_check CHECK (limit_cents >= 0)
) LOCALITY REGIONAL BY TABLE IN PRIMARY REGION;
