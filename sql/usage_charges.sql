CREATE TABLE public.usage_charges (
    org_uuid STRING NOT NULL,
    app_uuid STRING NOT NULL,
    metric STRING NOT NULL,
    charge_month DATE NOT NULL,
    provider_subscription_id STRING NOT NULL,
    quantity DECIMAL NOT NULL,
    amount_cents INT NOT NULL,
    currency STRING NOT NULL,
    description STRING NOT NULL,
    provider_invoice_item_id STRING NULL,
    invoiced_at TIMESTAMP NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP():::TIMESTAMP,
    CONSTRAINT usage_charges_pkey PRIMARY KEY (org_uuid ASC, app_uuid ASC, metric ASC, charge_month ASC, provider_subscription_id ASC),
    CONSTRAINT usage_charges_org_uuid_fkey FOREIGN KEY (org_uuid) REFERENCES public.organisations(org_uuid) ON DELETE CASCADE,
    CONSTRAINT usage_charges_app_uuid_fkey FOREIGN KEY (app_uuid) REFERENCES public.apps(app_uuid) ON DELETE CASCADE,
    CONSTRAINT usage_charges_month_check CHECK (extract(day FROM charge_month) = 1),
    CONSTRAINT usage_charges_amount_check CHECK (amount_cents >= 0)
) LOCALITY REGIONAL BY TABLE IN PRIMARY REGION;
