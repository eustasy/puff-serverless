CREATE TABLE public.seat_shortfalls (
    subscription_uuid STRING NOT NULL,
    tier STRING NOT NULL,
    day DATE NOT NULL,
    quantity_over INT NOT NULL,
    CONSTRAINT seat_shortfalls_pkey PRIMARY KEY (subscription_uuid ASC, tier ASC, day ASC),
    CONSTRAINT seat_shortfalls_subscription_uuid_fkey FOREIGN KEY (subscription_uuid) REFERENCES public.subscriptions(subscription_uuid) ON DELETE CASCADE,
    CONSTRAINT seat_shortfalls_quantity_check CHECK (quantity_over >= 1)
) LOCALITY REGIONAL BY TABLE IN PRIMARY REGION;
