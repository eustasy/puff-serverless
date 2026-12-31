CREATE TABLE public.subscription_items (
    subscription_uuid STRING NOT NULL,
    tier STRING NOT NULL,
    provider_item_id STRING NOT NULL,
    accepted_quantity INT NOT NULL,
    warned_at TIMESTAMP NULL,
    warned_over INT NOT NULL DEFAULT 0,
    CONSTRAINT subscription_items_pkey PRIMARY KEY (subscription_uuid ASC, tier ASC),
    CONSTRAINT subscription_items_subscription_uuid_fkey FOREIGN KEY (subscription_uuid) REFERENCES public.subscriptions(subscription_uuid) ON DELETE CASCADE,
    CONSTRAINT subscription_items_quantity_check CHECK (accepted_quantity >= 0)
) LOCALITY REGIONAL BY TABLE IN PRIMARY REGION;
