-- Sales-tax rates by ZIP code, refreshed twice a year from rate files the studio imports
-- (for example the free state rate tables published by tax-software companies).
-- Issued proposals and invoices keep the rate they were issued with; only drafts pick up new rates,
-- and only when the owner or finance applies them.

ALTER TABLE public.projects ADD COLUMN site_zip text CHECK (site_zip IS NULL OR site_zip ~ '^[0-9]{5}$');

-- Tax profiles created from the ZIP table remember which ZIP they came from.
ALTER TABLE public.tax_profiles ADD COLUMN zip text CHECK (zip IS NULL OR zip ~ '^[0-9]{5}$');
CREATE UNIQUE INDEX tax_profiles_one_per_zip ON public.tax_profiles (org_id, zip) WHERE zip IS NOT NULL AND NOT archived;

-- One row per imported file (per state).
CREATE TABLE public.tax_rate_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  state text NOT NULL CHECK (state ~ '^[A-Z]{2}$'),
  table_label text NOT NULL,            -- e.g. "2026-07" (the period the file covers)
  source text NOT NULL DEFAULT '',
  file_name text NOT NULL DEFAULT '',
  row_count int NOT NULL,
  imported_by uuid,
  imported_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tax_rate_imports_state_idx ON public.tax_rate_imports (org_id, state, imported_at DESC);

-- The current rate for each ZIP code (replaced state by state on each import).
CREATE TABLE public.tax_zip_rates (
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  zip text NOT NULL CHECK (zip ~ '^[0-9]{5}$'),
  state text NOT NULL CHECK (state ~ '^[A-Z]{2}$'),
  region_name text NOT NULL DEFAULT '',
  combined_ppm int NOT NULL CHECK (combined_ppm BETWEEN 0 AND 250000),
  state_ppm int,
  county_ppm int,
  city_ppm int,
  special_ppm int,
  risk_level int,
  import_id uuid NOT NULL REFERENCES public.tax_rate_imports(id) ON DELETE CASCADE,
  PRIMARY KEY (org_id, zip)
);
CREATE INDEX tax_zip_rates_state_idx ON public.tax_zip_rates (org_id, state);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tax_rate_imports','tax_zip_rates'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon', t);
    EXECUTE format('GRANT ALL ON public.%I TO service_role', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated', t);
    -- Published tax rates are not confidential: staff may read; owner / finance import.
    EXECUTE format('CREATE POLICY staff_read ON public.%I FOR SELECT TO authenticated USING (public.ow_is_staff(org_id))', t);
    EXECUTE format('CREATE POLICY finance_write ON public.%I FOR ALL TO authenticated USING (public.ow_can_see_costs(org_id)) WITH CHECK (public.ow_can_see_costs(org_id))', t);
  END LOOP;
END $$;
