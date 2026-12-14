-- Otherwell Studio OS — Phase 1 foundation.
-- Money is bigint cents, percentages are integer ppm (1% = 10000), hours are integer centi-hours.
-- Every row carries org_id and is isolated by row-level security.

/* ───────────── Organizations, members, roles ───────────── */

CREATE TYPE public.ow_role AS ENUM (
  'owner', 'design_manager', 'designer', 'junior_designer', 'contractor', 'financial_admin', 'client'
);

CREATE TABLE public.organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.organization_memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  role public.ow_role NOT NULL,
  -- For role = client: the one client this user may see (through the portal functions only).
  client_id uuid,
  display_name text NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, user_id)
);
CREATE INDEX organization_memberships_user_idx ON public.organization_memberships (user_id) WHERE active;

-- Security-definer helpers so policies never recurse through RLS on memberships.
CREATE FUNCTION public.ow_has_role(_org uuid, _roles public.ow_role[])
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.organization_memberships m
    WHERE m.org_id = _org AND m.user_id = auth.uid() AND m.active AND m.role = ANY(_roles)
  )
$$;

CREATE FUNCTION public.ow_is_staff(_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.ow_has_role(_org, ARRAY['owner','design_manager','designer','junior_designer','financial_admin']::public.ow_role[])
$$;

-- Labor rates, compensation, supplier costs and margins.
CREATE FUNCTION public.ow_can_see_costs(_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.ow_has_role(_org, ARRAY['owner','financial_admin']::public.ow_role[])
$$;

CREATE FUNCTION public.ow_can_manage_design(_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.ow_has_role(_org, ARRAY['owner','design_manager']::public.ow_role[])
$$;

CREATE FUNCTION public.ow_is_owner(_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.ow_has_role(_org, ARRAY['owner']::public.ow_role[])
$$;

/* ───────────── Audit (append-only) ───────────── */

CREATE TABLE public.audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  actor_user_id uuid,
  entity text NOT NULL,
  entity_id uuid,
  action text NOT NULL,
  before jsonb,
  after jsonb,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_events_entity_idx ON public.audit_events (org_id, entity, entity_id, created_at DESC);

CREATE FUNCTION public.ow_forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are immutable (append-only)', TG_TABLE_NAME USING ERRCODE = 'P0001';
END $$;

CREATE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE ON public.audit_events
  FOR EACH ROW EXECUTE FUNCTION public.ow_forbid_change();

-- Generic row audit: writes before/after JSON for financial configuration tables.
CREATE FUNCTION public.ow_audit_row() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _org uuid;
  _id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    _org := OLD.org_id; _id := OLD.id;
  ELSE
    _org := NEW.org_id; _id := NEW.id;
  END IF;
  INSERT INTO public.audit_events (org_id, actor_user_id, entity, entity_id, action, before, after, reason)
  VALUES (
    _org, auth.uid(), TG_TABLE_NAME, _id, lower(TG_OP),
    CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD) END,
    CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN to_jsonb(NEW) END,
    nullif(current_setting('ow.audit_reason', true), '')
  );
  RETURN COALESCE(NEW, OLD);
END $$;

CREATE FUNCTION public.ow_touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END $$;

/* ───────────── Clients and projects ───────────── */

CREATE TABLE public.clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  business_name text NOT NULL DEFAULT '',
  industry text NOT NULL DEFAULT '',
  facility_type text NOT NULL DEFAULT '',
  website text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  -- Link to the existing Otherwell CRM lead this client came from (public.leads.id).
  source_lead_id uuid,
  archived boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX clients_org_idx ON public.clients (org_id, name);
CREATE UNIQUE INDEX clients_org_lead_idx ON public.clients (org_id, source_lead_id) WHERE source_lead_id IS NOT NULL;
CREATE TRIGGER clients_touch BEFORE UPDATE ON public.clients FOR EACH ROW EXECUTE FUNCTION public.ow_touch_updated_at();

ALTER TABLE public.organization_memberships
  ADD CONSTRAINT organization_memberships_client_fk FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE SET NULL,
  ADD CONSTRAINT organization_memberships_client_role CHECK ((role = 'client') = (client_id IS NOT NULL));

CREATE TABLE public.client_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  name text NOT NULL,
  title text NOT NULL DEFAULT '',
  email text NOT NULL DEFAULT '',
  phone text NOT NULL DEFAULT '',
  is_primary boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX client_contacts_client_idx ON public.client_contacts (client_id);

CREATE TYPE public.ow_complexity AS ENUM ('standard', 'elevated', 'complex', 'specialized');
CREATE TYPE public.ow_condition AS ENUM ('new_construction', 'renovation', 'refresh');
CREATE TYPE public.ow_project_status AS ENUM ('intake', 'estimating', 'proposed', 'active', 'on_hold', 'completed', 'cancelled');

CREATE TABLE public.projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES public.clients(id) ON DELETE RESTRICT,
  name text NOT NULL,
  location text NOT NULL DEFAULT '',
  facility_type text NOT NULL DEFAULT '',
  construction_type public.ow_condition NOT NULL DEFAULT 'renovation',
  status public.ow_project_status NOT NULL DEFAULT 'intake',
  complexity public.ow_complexity NOT NULL DEFAULT 'standard',
  default_revision_rounds int NOT NULL DEFAULT 2 CHECK (default_revision_rounds BETWEEN 0 AND 20),
  budget_cents bigint CHECK (budget_cents IS NULL OR budget_cents >= 0),
  target_opening date,
  desired_completion date,
  -- Discovery/intake answers (Section 4). Never patient-identifiable information.
  intake jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX projects_org_idx ON public.projects (org_id, status);
CREATE INDEX projects_client_idx ON public.projects (client_id);
CREATE TRIGGER projects_touch BEFORE UPDATE ON public.projects FOR EACH ROW EXECUTE FUNCTION public.ow_touch_updated_at();

CREATE TABLE public.room_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  key text NOT NULL,
  name text NOT NULL,
  default_sqft int NOT NULL CHECK (default_sqft >= 0),
  complexity public.ow_complexity NOT NULL DEFAULT 'standard',
  service_codes text[] NOT NULL DEFAULT '{}',
  deliverables jsonb NOT NULL DEFAULT '{}'::jsonb,
  notes text NOT NULL DEFAULT '',
  archived boolean NOT NULL DEFAULT false,
  UNIQUE (org_id, key)
);

CREATE TABLE public.rooms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  code text NOT NULL,
  name text NOT NULL,
  template_key text NOT NULL DEFAULT 'custom',
  sqft int NOT NULL CHECK (sqft >= 0),
  complexity public.ow_complexity NOT NULL DEFAULT 'standard',
  condition public.ow_condition NOT NULL DEFAULT 'renovation',
  repeat_of_room_id uuid REFERENCES public.rooms(id) ON DELETE SET NULL,
  revision_rounds int NOT NULL DEFAULT 2 CHECK (revision_rounds BETWEEN 0 AND 20),
  notes text NOT NULL DEFAULT '',
  exclusions text NOT NULL DEFAULT '',
  dependencies text NOT NULL DEFAULT '',
  sort int NOT NULL DEFAULT 0,
  CHECK (repeat_of_room_id IS DISTINCT FROM id)
);
CREATE INDEX rooms_project_idx ON public.rooms (project_id, sort);

/* ───────────── Service library ───────────── */

CREATE TYPE public.ow_service_category AS ENUM ('discovery', 'experience', 'design', 'documentation', 'implementation');
CREATE TYPE public.ow_tier AS ENUM ('essential', 'enhanced', 'comprehensive');
CREATE TYPE public.ow_billing_method AS ENUM (
  'fixed_fee', 'hourly_estimated', 'actual_hourly', 'capped_hourly', 'per_room', 'per_sqft',
  'per_deliverable', 'merchandise', 'cost_plus', 'procurement_fee', 'reimbursable', 'retainer'
);
CREATE TYPE public.ow_tax_class AS ENUM (
  'professional_service', 'taxable_service', 'merchandise', 'fabrication', 'installation',
  'shipping', 'reimbursable', 'exempt', 'unclassified'
);
CREATE TYPE public.ow_role_code AS ENUM ('principal', 'clinical', 'designer', 'technical', 'pm', 'procurement', 'junior');

CREATE TABLE public.service_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  code text NOT NULL,
  name text NOT NULL,
  category public.ow_service_category NOT NULL,
  scope text NOT NULL CHECK (scope IN ('project', 'room')),
  role_code public.ow_role_code NOT NULL,
  baseline_ch int NOT NULL DEFAULT 0 CHECK (baseline_ch >= 0),
  per_ksqft_ch int NOT NULL DEFAULT 0 CHECK (per_ksqft_ch >= 0),
  per_room_ch int NOT NULL DEFAULT 0 CHECK (per_room_ch >= 0),
  per_deliverable_ch int NOT NULL DEFAULT 0 CHECK (per_deliverable_ch >= 0),
  default_deliverables int NOT NULL DEFAULT 0 CHECK (default_deliverables >= 0),
  deliverable_label text NOT NULL DEFAULT 'deliverables',
  complexity_sensitive boolean NOT NULL DEFAULT false,
  revision_ch int NOT NULL DEFAULT 0 CHECK (revision_ch >= 0),
  coordination_ppm int NOT NULL DEFAULT 0 CHECK (coordination_ppm BETWEEN 0 AND 1000000),
  min_ch int NOT NULL DEFAULT 0 CHECK (min_ch >= 0),
  max_ch int CHECK (max_ch IS NULL OR max_ch >= min_ch),
  reuse_eligible boolean NOT NULL DEFAULT false,
  reuse_ppm int NOT NULL DEFAULT 1000000 CHECK (reuse_ppm BETWEEN 0 AND 1000000),
  default_billing public.ow_billing_method NOT NULL DEFAULT 'fixed_fee',
  tax_class public.ow_tax_class NOT NULL DEFAULT 'professional_service',
  tier public.ow_tier NOT NULL DEFAULT 'essential',
  client_description text NOT NULL DEFAULT '',
  internal_notes text NOT NULL DEFAULT '',
  requires_qualified_professional text,
  archived boolean NOT NULL DEFAULT false,
  revision int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, code)
);
CREATE TRIGGER service_templates_touch BEFORE UPDATE ON public.service_templates FOR EACH ROW EXECUTE FUNCTION public.ow_touch_updated_at();
CREATE TRIGGER service_templates_audit AFTER INSERT OR UPDATE OR DELETE ON public.service_templates FOR EACH ROW EXECUTE FUNCTION public.ow_audit_row();

CREATE TABLE public.service_packages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  service_codes text[] NOT NULL DEFAULT '{}',
  archived boolean NOT NULL DEFAULT false
);

/* ───────────── Rate cards (versioned) ───────────── */

CREATE TABLE public.rate_cards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX rate_cards_one_default ON public.rate_cards (org_id) WHERE is_default;

-- A rate change creates a new version. A version referenced by an accepted estimate is locked.
CREATE TABLE public.rate_card_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  rate_card_id uuid NOT NULL REFERENCES public.rate_cards(id) ON DELETE CASCADE,
  version_number int NOT NULL,
  note text NOT NULL DEFAULT '',
  locked boolean NOT NULL DEFAULT false,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (rate_card_id, version_number)
);

-- Client-facing billing rates (visible to staff).
CREATE TABLE public.rate_card_roles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES public.rate_card_versions(id) ON DELETE CASCADE,
  role_code public.ow_role_code NOT NULL,
  name text NOT NULL,
  client_rate_cents bigint NOT NULL CHECK (client_rate_cents >= 0),
  UNIQUE (version_id, role_code)
);

-- Internal labor cost (owner / financial admin only), components kept separate.
CREATE TABLE public.rate_card_role_costs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES public.rate_card_versions(id) ON DELETE CASCADE,
  role_code public.ow_role_code NOT NULL,
  cost_basis jsonb NOT NULL,
  cost_rate_cents bigint NOT NULL CHECK (cost_rate_cents >= 0),
  cost_includes_overhead boolean NOT NULL DEFAULT false,
  UNIQUE (version_id, role_code)
);

CREATE FUNCTION public.ow_rate_version_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE _v uuid := COALESCE(OLD.version_id, NEW.version_id);
BEGIN
  IF EXISTS (SELECT 1 FROM public.rate_card_versions WHERE id = _v AND locked) THEN
    RAISE EXCEPTION 'rate card version % is locked by an accepted contract; create a new version instead', _v
      USING ERRCODE = 'P0001';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER rate_card_roles_guard BEFORE INSERT OR UPDATE OR DELETE ON public.rate_card_roles FOR EACH ROW EXECUTE FUNCTION public.ow_rate_version_guard();
CREATE TRIGGER rate_card_role_costs_guard BEFORE INSERT OR UPDATE OR DELETE ON public.rate_card_role_costs FOR EACH ROW EXECUTE FUNCTION public.ow_rate_version_guard();
CREATE TRIGGER rate_card_roles_audit AFTER INSERT OR UPDATE OR DELETE ON public.rate_card_roles FOR EACH ROW EXECUTE FUNCTION public.ow_audit_row();
CREATE TRIGGER rate_card_role_costs_audit AFTER INSERT OR UPDATE OR DELETE ON public.rate_card_role_costs FOR EACH ROW EXECUTE FUNCTION public.ow_audit_row();

CREATE FUNCTION public.ow_rate_version_unlock_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.locked AND NOT NEW.locked THEN
    RAISE EXCEPTION 'a locked rate card version cannot be unlocked' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER rate_card_versions_unlock_guard BEFORE UPDATE ON public.rate_card_versions FOR EACH ROW EXECUTE FUNCTION public.ow_rate_version_unlock_guard();

/* ───────────── Settings, tax, team, vendors ───────────── */

CREATE TABLE public.pricing_settings (
  org_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  target_margin_ppm int NOT NULL DEFAULT 400000 CHECK (target_margin_ppm BETWEEN 0 AND 999999),
  restricted_margin_ppm int NOT NULL DEFAULT 250000 CHECK (restricted_margin_ppm BETWEEN 0 AND 999999),
  overhead_per_hour_cents bigint NOT NULL DEFAULT 0 CHECK (overhead_per_hour_cents >= 0),
  hour_increment_ch int NOT NULL DEFAULT 25 CHECK (hour_increment_ch BETWEEN 1 AND 100),
  billing_increment_ch int NOT NULL DEFAULT 25 CHECK (billing_increment_ch BETWEEN 1 AND 100),
  complexity_ppm jsonb NOT NULL DEFAULT '{"standard":1000000,"elevated":1150000,"complex":1300000,"specialized":1500000}'::jsonb,
  proposal_valid_days int NOT NULL DEFAULT 30,
  CHECK (restricted_margin_ppm <= target_margin_ppm)
);
CREATE TRIGGER pricing_settings_audit AFTER INSERT OR UPDATE ON public.pricing_settings FOR EACH ROW EXECUTE FUNCTION public.ow_audit_row();

CREATE TABLE public.tax_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  jurisdiction text NOT NULL,
  rate_ppm int NOT NULL CHECK (rate_ppm BETWEEN 0 AND 500000),
  taxable_classes public.ow_tax_class[] NOT NULL DEFAULT '{merchandise,fabrication}',
  source text NOT NULL DEFAULT '',
  archived boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER tax_profiles_audit AFTER INSERT OR UPDATE OR DELETE ON public.tax_profiles FOR EACH ROW EXECUTE FUNCTION public.ow_audit_row();

CREATE TYPE public.ow_member_kind AS ENUM ('owner', 'employee', 'independent_business', 'vendor');

CREATE TABLE public.team_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid,
  name text NOT NULL,
  -- Never inferred automatically: worker classification is a legal decision recorded by the owner.
  kind public.ow_member_kind NOT NULL,
  role_code public.ow_role_code,
  skills text[] NOT NULL DEFAULT '{}',
  weekly_capacity_ch int NOT NULL DEFAULT 4000,
  agreement_status text NOT NULL DEFAULT 'not_started',
  active boolean NOT NULL DEFAULT true
);

-- Compensation is sensitive: separate table, owner / financial admin only.
CREATE TABLE public.team_member_compensation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  team_member_id uuid NOT NULL REFERENCES public.team_members(id) ON DELETE CASCADE,
  cost_basis jsonb NOT NULL,
  client_rate_cents bigint,
  effective_from date NOT NULL DEFAULT current_date,
  UNIQUE (team_member_id, effective_from)
);
CREATE TRIGGER team_member_compensation_audit AFTER INSERT OR UPDATE OR DELETE ON public.team_member_compensation FOR EACH ROW EXECUTE FUNCTION public.ow_audit_row();

CREATE TABLE public.vendors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  kind text NOT NULL DEFAULT 'supplier',
  contact_name text NOT NULL DEFAULT '',
  email text NOT NULL DEFAULT '',
  phone text NOT NULL DEFAULT '',
  website text NOT NULL DEFAULT '',
  trade_terms text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  archived boolean NOT NULL DEFAULT false
);

/* ───────────── Human-readable numbering (concurrency-safe) ───────────── */

CREATE TABLE public.document_sequences (
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  kind text NOT NULL,
  year int NOT NULL,
  last_value int NOT NULL,
  PRIMARY KEY (org_id, kind, year)
);

-- One atomic upsert: concurrent callers serialize on the row lock, so numbers never repeat.
CREATE FUNCTION public.ow_next_document_number(_org uuid, _kind text, _prefix text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _year int := extract(year FROM now())::int;
  _n int;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.ow_is_staff(_org) THEN
    RAISE EXCEPTION 'not permitted' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.document_sequences AS s (org_id, kind, year, last_value)
  VALUES (_org, _kind, _year, 1)
  ON CONFLICT (org_id, kind, year) DO UPDATE SET last_value = s.last_value + 1
  RETURNING last_value INTO _n;
  RETURN _prefix || '-' || _year || '-' || lpad(_n::text, 4, '0');
END $$;

/* ───────────── Estimates ───────────── */

CREATE TYPE public.ow_estimate_status AS ENUM ('draft', 'submitted', 'accepted', 'rejected', 'superseded', 'withdrawn');

CREATE TABLE public.estimates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  number text NOT NULL,
  title text NOT NULL,
  kind text NOT NULL DEFAULT 'proposal' CHECK (kind IN ('preliminary', 'proposal')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number)
);
CREATE INDEX estimates_project_idx ON public.estimates (project_id);

CREATE TABLE public.estimate_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  estimate_id uuid NOT NULL REFERENCES public.estimates(id) ON DELETE CASCADE,
  version_number int NOT NULL,
  status public.ow_estimate_status NOT NULL DEFAULT 'draft',
  -- Editable draft inputs (rooms, selections, discounts, schedule). Frozen once submitted.
  inputs jsonb NOT NULL,
  rate_card_version_id uuid NOT NULL REFERENCES public.rate_card_versions(id),
  tax_profile_id uuid REFERENCES public.tax_profiles(id),
  -- Client-safe totals (no cost or margin).
  contract_cents bigint NOT NULL DEFAULT 0,
  tax_cents bigint NOT NULL DEFAULT 0,
  total_cents bigint NOT NULL DEFAULT 0,
  services_cents bigint NOT NULL DEFAULT 0,
  goods_cents bigint NOT NULL DEFAULT 0,
  has_blocking_issues boolean NOT NULL DEFAULT false,
  requires_owner_approval boolean NOT NULL DEFAULT false,
  owner_approval_id uuid,
  proposal jsonb NOT NULL DEFAULT '{}'::jsonb,
  valid_until date,
  snapshot_id uuid,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz,
  decided_at timestamptz,
  UNIQUE (estimate_id, version_number)
);
CREATE UNIQUE INDEX estimate_versions_one_draft ON public.estimate_versions (estimate_id) WHERE status = 'draft';
CREATE UNIQUE INDEX estimate_versions_one_accepted ON public.estimate_versions (estimate_id) WHERE status = 'accepted';

-- Internal results (costs, margins, reasons): owner / financial admin only.
CREATE TABLE public.estimate_version_internals (
  version_id uuid PRIMARY KEY REFERENCES public.estimate_versions(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  result jsonb NOT NULL,
  services_margin_ppm int,
  goods_margin_ppm int,
  contribution_cents bigint NOT NULL,
  computed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.estimate_line_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES public.estimate_versions(id) ON DELETE CASCADE,
  line_key text NOT NULL,
  source text NOT NULL CHECK (source IN ('service', 'custom')),
  service_template_id uuid REFERENCES public.service_templates(id),
  -- Draft rooms live in the version's inputs; they become rows in public.rooms on acceptance.
  room_key text,
  label text NOT NULL,
  description text NOT NULL DEFAULT '',
  category text NOT NULL,
  bucket text NOT NULL CHECK (bucket IN ('services', 'goods', 'pass_through')),
  method public.ow_billing_method NOT NULL,
  role_code public.ow_role_code,
  hours_ch int NOT NULL DEFAULT 0,
  client_rate_cents bigint NOT NULL DEFAULT 0,
  quantity int NOT NULL DEFAULT 1,
  unit_price_cents bigint NOT NULL DEFAULT 0,
  gross_cents bigint NOT NULL,
  discount_cents bigint NOT NULL DEFAULT 0,
  net_cents bigint NOT NULL,
  tax_class public.ow_tax_class NOT NULL,
  tax_cents bigint NOT NULL DEFAULT 0,
  cap_cents bigint,
  tier public.ow_tier NOT NULL DEFAULT 'essential',
  optional boolean NOT NULL DEFAULT false,
  client_direct boolean NOT NULL DEFAULT false,
  sort int NOT NULL DEFAULT 0,
  UNIQUE (version_id, line_key),
  CHECK (net_cents = gross_cents - discount_cents)
);

CREATE TABLE public.estimate_line_costs (
  line_id uuid PRIMARY KEY REFERENCES public.estimate_line_items(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  cost_rate_cents bigint NOT NULL DEFAULT 0,
  labor_cost_cents bigint NOT NULL DEFAULT 0,
  vendor_cost_cents bigint NOT NULL DEFAULT 0,
  overhead_cents bigint NOT NULL DEFAULT 0
);

-- Immutability: only drafts change. Submitted/accepted versions can only move status forward.
CREATE FUNCTION public.ow_estimate_version_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'only draft estimate versions can be deleted' USING ERRCODE = 'P0001';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status = 'draft' THEN
    RETURN NEW;
  END IF;
  -- Non-draft: every column except status / decision metadata is frozen.
  IF (to_jsonb(NEW) - ARRAY['status','decided_at','updated_at','owner_approval_id','snapshot_id'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status','decided_at','updated_at','owner_approval_id','snapshot_id']) THEN
    RAISE EXCEPTION 'estimate version % is % and immutable; create a revision or change order', OLD.version_number, OLD.status
      USING ERRCODE = 'P0001';
  END IF;
  IF OLD.snapshot_id IS NOT NULL AND NEW.snapshot_id IS DISTINCT FROM OLD.snapshot_id THEN
    RAISE EXCEPTION 'snapshot of an issued estimate cannot be replaced' USING ERRCODE = 'P0001';
  END IF;
  IF NOT (
    (OLD.status = 'submitted' AND NEW.status IN ('submitted', 'accepted', 'rejected', 'withdrawn')) OR
    (OLD.status = 'accepted' AND NEW.status IN ('accepted', 'superseded')) OR
    (OLD.status = NEW.status)
  ) THEN
    RAISE EXCEPTION 'invalid estimate status change % → %', OLD.status, NEW.status USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER estimate_versions_guard BEFORE UPDATE OR DELETE ON public.estimate_versions FOR EACH ROW EXECUTE FUNCTION public.ow_estimate_version_guard();

CREATE FUNCTION public.ow_estimate_child_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  _vid uuid;
  _status public.ow_estimate_status;
BEGIN
  IF TG_TABLE_NAME = 'estimate_line_costs' THEN
    SELECT li.version_id INTO _vid FROM public.estimate_line_items li WHERE li.id = COALESCE(NEW.line_id, OLD.line_id);
  ELSE
    _vid := COALESCE(NEW.version_id, OLD.version_id);
  END IF;
  SELECT status INTO _status FROM public.estimate_versions WHERE id = _vid;
  IF _status IS NOT NULL AND _status <> 'draft' THEN
    RAISE EXCEPTION '% of a % estimate version are immutable', TG_TABLE_NAME, _status USING ERRCODE = 'P0001';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER estimate_line_items_guard BEFORE INSERT OR UPDATE OR DELETE ON public.estimate_line_items FOR EACH ROW EXECUTE FUNCTION public.ow_estimate_child_guard();
CREATE TRIGGER estimate_line_costs_guard BEFORE INSERT OR UPDATE OR DELETE ON public.estimate_line_costs FOR EACH ROW EXECUTE FUNCTION public.ow_estimate_child_guard();
CREATE TRIGGER estimate_version_internals_guard BEFORE INSERT OR UPDATE OR DELETE ON public.estimate_version_internals FOR EACH ROW EXECUTE FUNCTION public.ow_estimate_child_guard();

CREATE FUNCTION public.ow_estimate_status_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.audit_events (org_id, actor_user_id, entity, entity_id, action, before, after, reason)
  VALUES (NEW.org_id, auth.uid(), 'estimate_versions', NEW.id, 'status:' || NEW.status,
          jsonb_build_object('status', OLD.status), jsonb_build_object('status', NEW.status, 'version', NEW.version_number),
          nullif(current_setting('ow.audit_reason', true), ''));
  RETURN NEW;
END $$;
CREATE TRIGGER estimate_versions_status_audit AFTER UPDATE OF status ON public.estimate_versions
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION public.ow_estimate_status_audit();

/* ───────────── Snapshots, approvals, access links ───────────── */

CREATE TABLE public.document_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  entity text NOT NULL,
  entity_id uuid NOT NULL,
  kind text NOT NULL,
  -- Full internal snapshot (owner/finance) and the client-safe projection rendered to documents.
  internal_json jsonb NOT NULL,
  client_json jsonb NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX document_snapshots_entity_idx ON public.document_snapshots (entity, entity_id);
CREATE TRIGGER document_snapshots_immutable BEFORE UPDATE OR DELETE ON public.document_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.ow_forbid_change();

CREATE TABLE public.approval_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  entity text NOT NULL,
  entity_id uuid NOT NULL,
  kind text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('approved', 'rejected', 'accepted', 'commented')),
  actor_user_id uuid,
  actor_name text NOT NULL,
  actor_email text NOT NULL DEFAULT '',
  document_version int,
  snapshot_sha256 text,
  note text NOT NULL DEFAULT '',
  ip text,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX approval_records_entity_idx ON public.approval_records (entity, entity_id);
CREATE TRIGGER approval_records_immutable BEFORE UPDATE OR DELETE ON public.approval_records
  FOR EACH ROW EXECUTE FUNCTION public.ow_forbid_change();

ALTER TABLE public.estimate_versions
  ADD CONSTRAINT estimate_versions_snapshot_fk FOREIGN KEY (snapshot_id) REFERENCES public.document_snapshots(id),
  ADD CONSTRAINT estimate_versions_owner_approval_fk FOREIGN KEY (owner_approval_id) REFERENCES public.approval_records(id);

-- Scoped, unguessable client links. Only a SHA-256 of the token is stored.
CREATE TABLE public.client_access_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  estimate_version_id uuid REFERENCES public.estimate_versions(id) ON DELETE CASCADE,
  token_sha256 text NOT NULL UNIQUE CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  scope text NOT NULL DEFAULT 'proposal',
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

/* ───────────── Approved contract lines ───────────── */

CREATE TABLE public.contract_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  estimate_version_id uuid REFERENCES public.estimate_versions(id),
  change_order_id uuid,
  source_line_id uuid REFERENCES public.estimate_line_items(id),
  room_id uuid REFERENCES public.rooms(id) ON DELETE SET NULL,
  label text NOT NULL,
  bucket text NOT NULL,
  method public.ow_billing_method NOT NULL,
  role_code public.ow_role_code,
  approved_hours_ch int NOT NULL DEFAULT 0,
  cap_hours_ch int,
  client_rate_cents bigint NOT NULL DEFAULT 0,
  contract_cents bigint NOT NULL,
  tax_class public.ow_tax_class NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((estimate_version_id IS NULL) <> (change_order_id IS NULL))
);
CREATE INDEX contract_lines_project_idx ON public.contract_lines (project_id) WHERE active;

CREATE FUNCTION public.ow_contract_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'contract lines cannot be deleted; use a change order' USING ERRCODE = 'P0001';
  END IF;
  IF (to_jsonb(NEW) - 'active') IS DISTINCT FROM (to_jsonb(OLD) - 'active') THEN
    RAISE EXCEPTION 'contract lines are immutable; use a change order' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER contract_lines_guard BEFORE UPDATE OR DELETE ON public.contract_lines FOR EACH ROW EXECUTE FUNCTION public.ow_contract_line_guard();

/* ───────────── Row-level security ───────────── */

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'organizations','organization_memberships','audit_events','clients','client_contacts','projects',
    'room_templates','rooms','service_templates','service_packages','rate_cards','rate_card_versions',
    'rate_card_roles','rate_card_role_costs','pricing_settings','tax_profiles','team_members',
    'team_member_compensation','vendors','document_sequences','estimates','estimate_versions',
    'estimate_version_internals','estimate_line_items','estimate_line_costs','document_snapshots',
    'approval_records','client_access_links','contract_lines'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon', t);
    EXECUTE format('GRANT ALL ON public.%I TO service_role', t);
  END LOOP;
END $$;

-- Organizations and memberships
GRANT SELECT ON public.organizations TO authenticated;
CREATE POLICY org_read ON public.organizations FOR SELECT TO authenticated USING (public.ow_is_staff(id));
GRANT SELECT, INSERT, UPDATE ON public.organization_memberships TO authenticated;
CREATE POLICY membership_self ON public.organization_memberships FOR SELECT TO authenticated USING (user_id = auth.uid() OR public.ow_is_owner(org_id));
CREATE POLICY membership_owner_write ON public.organization_memberships FOR INSERT TO authenticated WITH CHECK (public.ow_is_owner(org_id));
CREATE POLICY membership_owner_update ON public.organization_memberships FOR UPDATE TO authenticated USING (public.ow_is_owner(org_id)) WITH CHECK (public.ow_is_owner(org_id));

-- Audit: readable by owner/finance; written only by security-definer triggers.
GRANT SELECT ON public.audit_events TO authenticated;
CREATE POLICY audit_read ON public.audit_events FOR SELECT TO authenticated USING (public.ow_can_see_costs(org_id));

-- Staff-visible operational tables: staff read/write within their org.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['clients','client_contacts','projects','rooms','estimates','estimate_versions','estimate_line_items','vendors'] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated', t);
    EXECUTE format('CREATE POLICY staff_all ON public.%I FOR ALL TO authenticated USING (public.ow_is_staff(org_id)) WITH CHECK (public.ow_is_staff(org_id))', t);
  END LOOP;
END $$;

-- Library and settings: staff read; owner / design manager (library) or owner / finance (money) write.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['room_templates','service_templates','service_packages'] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated', t);
    EXECUTE format('CREATE POLICY staff_read ON public.%I FOR SELECT TO authenticated USING (public.ow_is_staff(org_id))', t);
    EXECUTE format('CREATE POLICY manager_write ON public.%I FOR ALL TO authenticated USING (public.ow_can_manage_design(org_id)) WITH CHECK (public.ow_can_manage_design(org_id))', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['rate_cards','rate_card_versions','rate_card_roles','pricing_settings','tax_profiles','team_members'] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated', t);
    EXECUTE format('CREATE POLICY staff_read ON public.%I FOR SELECT TO authenticated USING (public.ow_is_staff(org_id))', t);
    EXECUTE format('CREATE POLICY finance_write ON public.%I FOR ALL TO authenticated USING (public.ow_can_see_costs(org_id)) WITH CHECK (public.ow_can_see_costs(org_id))', t);
  END LOOP;
  -- Sensitive: costs, compensation, margins, internal snapshots.
  FOREACH t IN ARRAY ARRAY['rate_card_role_costs','team_member_compensation','estimate_version_internals','estimate_line_costs','document_snapshots','approval_records','client_access_links','contract_lines'] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated', t);
    EXECUTE format('CREATE POLICY finance_all ON public.%I FOR ALL TO authenticated USING (public.ow_can_see_costs(org_id)) WITH CHECK (public.ow_can_see_costs(org_id))', t);
  END LOOP;
END $$;

-- Staff (not just finance) may read the approved scope and approvals, but not snapshots' internals.
CREATE POLICY staff_read ON public.contract_lines FOR SELECT TO authenticated USING (public.ow_is_staff(org_id));
CREATE POLICY staff_read ON public.approval_records FOR SELECT TO authenticated USING (public.ow_is_staff(org_id));

/* ───────────── Client portal (no direct table access for clients) ───────────── */

-- Returns only the client-safe projection for a valid, unexpired, unrevoked token.
CREATE FUNCTION public.ow_portal_estimate(_token text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _link public.client_access_links;
  _v public.estimate_versions;
  _out jsonb;
BEGIN
  SELECT * INTO _link FROM public.client_access_links
  WHERE token_sha256 = encode(sha256(convert_to(_token, 'UTF8')), 'hex')
    AND revoked_at IS NULL AND expires_at > now();
  IF NOT FOUND OR _link.estimate_version_id IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT * INTO _v FROM public.estimate_versions WHERE id = _link.estimate_version_id AND org_id = _link.org_id;
  IF NOT FOUND OR _v.status = 'draft' THEN
    RETURN NULL;
  END IF;
  SELECT jsonb_build_object(
    'versionId', _v.id,
    'versionNumber', _v.version_number,
    'status', _v.status,
    'validUntil', _v.valid_until,
    'estimate', s.client_json,
    'sha256', s.sha256
  ) INTO _out
  FROM public.document_snapshots s WHERE s.id = _v.snapshot_id;
  RETURN _out;
END $$;
REVOKE ALL ON FUNCTION public.ow_portal_estimate(text) FROM public;
GRANT EXECUTE ON FUNCTION public.ow_portal_estimate(text) TO anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.ow_has_role(uuid, public.ow_role[]) FROM public;
GRANT EXECUTE ON FUNCTION public.ow_has_role(uuid, public.ow_role[]) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.ow_next_document_number(uuid, text, text) FROM public;
GRANT EXECUTE ON FUNCTION public.ow_next_document_number(uuid, text, text) TO authenticated, service_role;
