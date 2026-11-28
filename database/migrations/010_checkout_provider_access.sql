ALTER TABLE cs_trp_013_v2.gateway ADD COLUMN endpoint_checks jsonb;

ALTER TABLE cs_trp_013_v2.orders
  ADD COLUMN dashboard_link_url text,
  ADD COLUMN dashboard_order_correlation boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT dashboard_link_hosted CHECK (
    dashboard_link_url IS NULL OR (hosted_checkout AND price_version IS NULL AND payment_method IS NOT DISTINCT FROM 'credit_card')
  ),
  ADD CONSTRAINT dashboard_correlation_requires_link CHECK (
    NOT dashboard_order_correlation OR (dashboard_link_url IS NOT NULL AND checkout_provider_id IS NOT NULL)
  );
