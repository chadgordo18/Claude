-- Otherwell Studio OS — operational foundation for Phases 2–5.
-- Tables and integrity rules exist now so later phases build on tested constraints;
-- application workflows for them arrive phase by phase.

/* ───────────── Change orders ───────────── */

CREATE TYPE public.ow_change_order_status AS ENUM ('draft', 'submitted', 'accepted', 'rejected', 'withdrawn');

CREATE TABLE public.change_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  number text NOT NULL,
  reason text NOT NULL,
  explanation text NOT NULL DEFAULT '',
  schedule_effect_days int NOT NULL DEFAULT 0,
  -- Positive or negative. Billable only once accepted.
  amount_cents bigint NOT NULL,
  status public.ow_change_order_status NOT NULL DEFAULT 'draft',
  inputs jsonb NOT NULL DEFAULT '{}'::jsonb,
  snapshot_id uuid REFERENCES public.document_snapshots(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  UNIQUE (org_id, number)
);
ALTER TABLE public.contract_lines
  ADD CONSTRAINT contract_lines_change_order_fk FOREIGN KEY (change_order_id) REFERENCES public.change_orders(id);

CREATE FUNCTION public.ow_change_order_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'only draft change orders can be deleted' USING ERRCODE = 'P0001'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.status IN ('accepted', 'rejected', 'withdrawn') THEN
    RAISE EXCEPTION 'change order % is % and immutable', OLD.number, OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status = 'submitted' AND (to_jsonb(NEW) - ARRAY['status','decided_at']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status','decided_at']) THEN
    RAISE EXCEPTION 'a submitted change order cannot be edited' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER change_orders_guard BEFORE UPDATE OR DELETE ON public.change_orders FOR EACH ROW EXECUTE FUNCTION public.ow_change_order_guard();

/* ───────────── Tasks and time ───────────── */

CREATE TABLE public.tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  room_id uuid REFERENCES public.rooms(id) ON DELETE SET NULL,
  contract_line_id uuid REFERENCES public.contract_lines(id),
  name text NOT NULL,
  estimated_ch int NOT NULL DEFAULT 0,
  assignee_id uuid REFERENCES public.team_members(id),
  status text NOT NULL DEFAULT 'open',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE public.ow_time_status AS ENUM ('running', 'draft', 'submitted', 'approved', 'rejected');

CREATE TABLE public.time_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  team_member_id uuid NOT NULL REFERENCES public.team_members(id),
  project_id uuid NOT NULL REFERENCES public.projects(id),
  room_id uuid REFERENCES public.rooms(id) ON DELETE SET NULL,
  task_id uuid REFERENCES public.tasks(id) ON DELETE SET NULL,
  contract_line_id uuid REFERENCES public.contract_lines(id),
  work_date date NOT NULL,
  -- Timers store server timestamps so they survive refreshes.
  started_at timestamptz,
  ended_at timestamptz,
  paused_ch int NOT NULL DEFAULT 0,
  duration_ch int NOT NULL DEFAULT 0 CHECK (duration_ch >= 0),
  -- Client billing may round to the disclosed increment; compensation hours are never rounded.
  billable_ch int NOT NULL DEFAULT 0 CHECK (billable_ch >= 0),
  description text NOT NULL DEFAULT '',
  billable boolean NOT NULL DEFAULT true,
  billing_rate_cents bigint NOT NULL DEFAULT 0,
  cost_rate_cents bigint NOT NULL DEFAULT 0,
  status public.ow_time_status NOT NULL DEFAULT 'draft',
  approved_by uuid,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'running' OR (started_at IS NOT NULL AND ended_at IS NULL))
);
-- One running timer per person.
CREATE UNIQUE INDEX time_entries_one_running ON public.time_entries (team_member_id) WHERE status = 'running';
CREATE INDEX time_entries_project_idx ON public.time_entries (project_id, work_date);
CREATE TRIGGER time_entries_audit AFTER UPDATE OR DELETE ON public.time_entries FOR EACH ROW EXECUTE FUNCTION public.ow_audit_row();

CREATE TABLE public.expenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES public.projects(id),
  room_id uuid REFERENCES public.rooms(id) ON DELETE SET NULL,
  team_member_id uuid REFERENCES public.team_members(id),
  vendor_id uuid REFERENCES public.vendors(id),
  category text NOT NULL,
  description text NOT NULL DEFAULT '',
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0),
  reimbursable boolean NOT NULL DEFAULT false,
  markup_ppm int NOT NULL DEFAULT 0,
  tax_class public.ow_tax_class NOT NULL DEFAULT 'reimbursable',
  incurred_on date NOT NULL,
  receipt_attachment_id uuid,
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'approved', 'rejected')),
  created_at timestamptz NOT NULL DEFAULT now()
);

/* ───────────── Furniture, fabrication, purchasing ───────────── */

CREATE TYPE public.ow_purchasing_model AS ENUM ('client_direct', 'studio_resale', 'studio_disclosed');

CREATE TABLE public.furniture_products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  project_id uuid REFERENCES public.projects(id) ON DELETE CASCADE,
  room_id uuid REFERENCES public.rooms(id) ON DELETE SET NULL,
  vendor_id uuid REFERENCES public.vendors(id),
  name text NOT NULL,
  image_url text,
  product_url text,
  sku text NOT NULL DEFAULT '',
  quantity int NOT NULL DEFAULT 1 CHECK (quantity >= 0),
  dimensions text NOT NULL DEFAULT '',
  material text NOT NULL DEFAULT '',
  finish text NOT NULL DEFAULT '',
  commercial_notes text NOT NULL DEFAULT '',
  retail_price_cents bigint,
  trade_price_cents bigint,
  acquisition_cost_cents bigint,
  markup_ppm int,
  client_price_cents bigint,
  shipping_cents bigint NOT NULL DEFAULT 0,
  receiving_cents bigint NOT NULL DEFAULT 0,
  storage_cents bigint NOT NULL DEFAULT 0,
  installation_cents bigint NOT NULL DEFAULT 0,
  warranty text NOT NULL DEFAULT '',
  lead_time_weeks int,
  tax_class public.ow_tax_class NOT NULL DEFAULT 'merchandise',
  purchasing_model public.ow_purchasing_model NOT NULL DEFAULT 'studio_resale',
  approval_status text NOT NULL DEFAULT 'proposed' CHECK (approval_status IN ('proposed', 'client_approved', 'client_rejected', 'owner_approved')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.product_specifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES public.furniture_products(id) ON DELETE CASCADE,
  key text NOT NULL,
  value text NOT NULL,
  UNIQUE (product_id, key)
);

CREATE TABLE public.fabrication_estimates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  room_id uuid REFERENCES public.rooms(id) ON DELETE SET NULL,
  vendor_id uuid REFERENCES public.vendors(id),
  name text NOT NULL,
  contract_type text NOT NULL DEFAULT 'fixed_price' CHECK (contract_type IN ('fixed_price', 'time_and_materials')),
  -- Line items (materials, waste, labor, hardware, upholstery, finishes, freight, …) as structured JSON.
  components jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- True when the subcontractor quote already includes labor and materials (prevents double counting).
  quote_includes_labor_and_materials boolean NOT NULL DEFAULT false,
  quoted_cents bigint NOT NULL DEFAULT 0,
  committed_cents bigint NOT NULL DEFAULT 0,
  actual_cents bigint NOT NULL DEFAULT 0,
  contingency_ppm int NOT NULL DEFAULT 0,
  markup_ppm int NOT NULL DEFAULT 0,
  tax_class public.ow_tax_class NOT NULL DEFAULT 'fabrication',
  design_intent_only boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE public.ow_po_status AS ENUM ('draft', 'approved', 'ordered', 'in_production', 'shipped', 'received', 'installed', 'returned', 'cancelled');

CREATE TABLE public.purchase_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES public.projects(id),
  vendor_id uuid NOT NULL REFERENCES public.vendors(id),
  number text NOT NULL,
  status public.ow_po_status NOT NULL DEFAULT 'draft',
  freight_cents bigint NOT NULL DEFAULT 0,
  owner_approval_id uuid REFERENCES public.approval_records(id),
  client_approval_id uuid REFERENCES public.approval_records(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number),
  -- No order is placed without an owner approval on record.
  CHECK (status IN ('draft', 'cancelled') OR owner_approval_id IS NOT NULL)
);

CREATE TABLE public.purchase_order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  purchase_order_id uuid NOT NULL REFERENCES public.purchase_orders(id) ON DELETE CASCADE,
  product_id uuid REFERENCES public.furniture_products(id),
  room_id uuid REFERENCES public.rooms(id) ON DELETE SET NULL,
  description text NOT NULL,
  quantity int NOT NULL CHECK (quantity > 0),
  received_quantity int NOT NULL DEFAULT 0 CHECK (received_quantity >= 0),
  unit_cost_cents bigint NOT NULL CHECK (unit_cost_cents >= 0),
  allocated_freight_cents bigint NOT NULL DEFAULT 0,
  status public.ow_po_status NOT NULL DEFAULT 'draft',
  substitution_of uuid REFERENCES public.purchase_order_items(id)
);

CREATE TABLE public.supplier_bills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  vendor_id uuid NOT NULL REFERENCES public.vendors(id),
  purchase_order_id uuid REFERENCES public.purchase_orders(id),
  project_id uuid REFERENCES public.projects(id),
  bill_number text NOT NULL,
  amount_cents bigint NOT NULL,
  is_contractor_invoice boolean NOT NULL DEFAULT false,
  due_on date,
  paid_on date,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'approved', 'paid', 'void')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, vendor_id, bill_number)
);

/* ───────────── Invoices and payments ───────────── */

CREATE TYPE public.ow_invoice_status AS ENUM ('draft', 'issued', 'partially_paid', 'paid', 'overdue', 'void');

CREATE TABLE public.invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES public.projects(id),
  client_id uuid NOT NULL REFERENCES public.clients(id),
  -- Assigned from ow_next_document_number at issue time; drafts have none.
  number text,
  status public.ow_invoice_status NOT NULL DEFAULT 'draft',
  -- Idempotency: the same generation request can never create two invoices.
  idempotency_key text NOT NULL,
  issue_date date,
  due_date date,
  subtotal_cents bigint NOT NULL DEFAULT 0,
  tax_cents bigint NOT NULL DEFAULT 0,
  total_cents bigint NOT NULL DEFAULT 0,
  paid_cents bigint NOT NULL DEFAULT 0 CHECK (paid_cents >= 0),
  replaces_invoice_id uuid REFERENCES public.invoices(id),
  snapshot_id uuid REFERENCES public.document_snapshots(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, idempotency_key),
  UNIQUE (org_id, number),
  CHECK (status = 'draft' OR number IS NOT NULL),
  CHECK (paid_cents <= total_cents OR status = 'void')
);

CREATE TABLE public.invoice_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
  -- Every charge traces to approved scope.
  contract_line_id uuid REFERENCES public.contract_lines(id),
  change_order_id uuid REFERENCES public.change_orders(id),
  expense_id uuid REFERENCES public.expenses(id),
  milestone_label text,
  room_id uuid REFERENCES public.rooms(id) ON DELETE SET NULL,
  description text NOT NULL,
  quantity_ch int,
  rate_cents bigint,
  amount_cents bigint NOT NULL,
  tax_class public.ow_tax_class NOT NULL,
  tax_rate_ppm int NOT NULL DEFAULT 0,
  tax_cents bigint NOT NULL DEFAULT 0,
  CHECK (contract_line_id IS NOT NULL OR change_order_id IS NOT NULL OR expense_id IS NOT NULL)
);

-- A time entry may be on at most one live invoice.
CREATE TABLE public.invoice_time_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  invoice_line_id uuid NOT NULL REFERENCES public.invoice_lines(id) ON DELETE CASCADE,
  time_entry_id uuid NOT NULL REFERENCES public.time_entries(id),
  active boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX invoice_time_entries_once ON public.invoice_time_entries (time_entry_id) WHERE active;

CREATE FUNCTION public.ow_invoice_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'issued invoices cannot be deleted; void them' USING ERRCODE = 'P0001'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.status = 'draft' THEN RETURN NEW; END IF;
  IF OLD.status = 'void' THEN RAISE EXCEPTION 'void invoices are final' USING ERRCODE = 'P0001'; END IF;
  IF (to_jsonb(NEW) - ARRAY['status','paid_cents']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status','paid_cents']) THEN
    RAISE EXCEPTION 'issued invoice % is immutable; void it or issue a credit note', OLD.number USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER invoices_guard BEFORE UPDATE OR DELETE ON public.invoices FOR EACH ROW EXECUTE FUNCTION public.ow_invoice_guard();

CREATE FUNCTION public.ow_invoice_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE _s public.ow_invoice_status;
BEGIN
  SELECT status INTO _s FROM public.invoices WHERE id = COALESCE(NEW.invoice_id, OLD.invoice_id);
  IF _s IS NOT NULL AND _s <> 'draft' THEN
    RAISE EXCEPTION 'lines of an issued invoice are immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER invoice_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON public.invoice_lines FOR EACH ROW EXECUTE FUNCTION public.ow_invoice_line_guard();
CREATE TRIGGER invoices_audit AFTER UPDATE OF status ON public.invoices FOR EACH ROW EXECUTE FUNCTION public.ow_audit_row();

CREATE TABLE public.payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES public.clients(id),
  received_on date NOT NULL,
  method text NOT NULL CHECK (method IN ('bank_transfer', 'check', 'card_via_provider', 'cash', 'other')),
  reference text NOT NULL DEFAULT '',
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  -- Deposit held as unapplied client funds until allocated; never counted twice.
  is_deposit boolean NOT NULL DEFAULT false,
  verified_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, client_id, method, reference, amount_cents, received_on)
);
CREATE TRIGGER payments_immutable BEFORE UPDATE OR DELETE ON public.payments FOR EACH ROW EXECUTE FUNCTION public.ow_forbid_change();

CREATE TABLE public.credit_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES public.clients(id),
  invoice_id uuid REFERENCES public.invoices(id),
  number text NOT NULL,
  reason text NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  tax_cents bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number)
);
CREATE TRIGGER credit_notes_immutable BEFORE UPDATE OR DELETE ON public.credit_notes FOR EACH ROW EXECUTE FUNCTION public.ow_forbid_change();

CREATE TABLE public.payment_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  payment_id uuid REFERENCES public.payments(id),
  credit_note_id uuid REFERENCES public.credit_notes(id),
  invoice_id uuid NOT NULL REFERENCES public.invoices(id),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((payment_id IS NULL) <> (credit_note_id IS NULL))
);

-- Allocations can never exceed the payment/credit or the invoice balance. Serialized per invoice.
CREATE FUNCTION public.ow_allocation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  _inv public.invoices;
  _source_total bigint;
  _source_used bigint;
BEGIN
  SELECT * INTO _inv FROM public.invoices WHERE id = NEW.invoice_id FOR UPDATE;
  IF _inv.status IN ('draft', 'void') THEN
    RAISE EXCEPTION 'cannot apply funds to a % invoice', _inv.status USING ERRCODE = 'P0001';
  END IF;
  IF _inv.paid_cents + NEW.amount_cents > _inv.total_cents THEN
    RAISE EXCEPTION 'allocation exceeds the invoice balance' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.payment_id IS NOT NULL THEN
    SELECT amount_cents INTO _source_total FROM public.payments WHERE id = NEW.payment_id FOR UPDATE;
    SELECT COALESCE(sum(amount_cents), 0) INTO _source_used FROM public.payment_allocations WHERE payment_id = NEW.payment_id;
  ELSE
    SELECT amount_cents + tax_cents INTO _source_total FROM public.credit_notes WHERE id = NEW.credit_note_id FOR UPDATE;
    SELECT COALESCE(sum(amount_cents), 0) INTO _source_used FROM public.payment_allocations WHERE credit_note_id = NEW.credit_note_id;
  END IF;
  IF _source_used + NEW.amount_cents > _source_total THEN
    RAISE EXCEPTION 'allocation exceeds the unapplied funds' USING ERRCODE = 'P0001';
  END IF;
  UPDATE public.invoices
     SET paid_cents = paid_cents + NEW.amount_cents,
         status = CASE WHEN paid_cents + NEW.amount_cents = total_cents THEN 'paid'::public.ow_invoice_status ELSE 'partially_paid'::public.ow_invoice_status END
   WHERE id = NEW.invoice_id;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_allocations_guard BEFORE INSERT ON public.payment_allocations FOR EACH ROW EXECUTE FUNCTION public.ow_allocation_guard();
CREATE TRIGGER payment_allocations_immutable BEFORE UPDATE OR DELETE ON public.payment_allocations FOR EACH ROW EXECUTE FUNCTION public.ow_forbid_change();

/* ───────────── Attachments, notifications, AI, automations ───────────── */

CREATE TABLE public.attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  entity text NOT NULL,
  entity_id uuid NOT NULL,
  storage_path text NOT NULL,
  file_name text NOT NULL,
  mime_type text NOT NULL,
  byte_size bigint NOT NULL,
  sha256 text,
  visibility text NOT NULL DEFAULT 'internal' CHECK (visibility IN ('internal', 'client')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid,
  kind text NOT NULL,
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  entity text,
  entity_id uuid,
  urgency int NOT NULL DEFAULT 2,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.ai_recommendations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  entity text NOT NULL,
  entity_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('built_in', 'manual_import')),
  model text,
  kind text NOT NULL,
  -- Validated against an explicit schema before storage; labelled "suggested, not verified".
  payload jsonb NOT NULL,
  assumptions jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'suggested' CHECK (status IN ('suggested', 'accepted', 'dismissed')),
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.automation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  rule text NOT NULL,
  -- (rule, event key) is unique, so an event never runs the same automation twice.
  event_key text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed', 'skipped')),
  attempts int NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, rule, event_key)
);

/* ───────────── RLS ───────────── */

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'change_orders','tasks','time_entries','expenses','furniture_products','product_specifications',
    'fabrication_estimates','purchase_orders','purchase_order_items','supplier_bills','invoices',
    'invoice_lines','invoice_time_entries','payments','credit_notes','payment_allocations',
    'attachments','notifications','ai_recommendations','automation_runs'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon', t);
    EXECUTE format('GRANT ALL ON public.%I TO service_role', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated', t);
  END LOOP;
  -- Staff-operational
  FOREACH t IN ARRAY ARRAY['change_orders','tasks','furniture_products','product_specifications','attachments','notifications','ai_recommendations'] LOOP
    EXECUTE format('CREATE POLICY staff_all ON public.%I FOR ALL TO authenticated USING (public.ow_is_staff(org_id)) WITH CHECK (public.ow_is_staff(org_id))', t);
  END LOOP;
  -- Money and supplier costs: owner / financial admin
  FOREACH t IN ARRAY ARRAY['fabrication_estimates','purchase_orders','purchase_order_items','supplier_bills','invoices','invoice_lines','invoice_time_entries','payments','credit_notes','payment_allocations','automation_runs'] LOOP
    EXECUTE format('CREATE POLICY finance_all ON public.%I FOR ALL TO authenticated USING (public.ow_can_see_costs(org_id)) WITH CHECK (public.ow_can_see_costs(org_id))', t);
  END LOOP;
END $$;

-- Time and expenses: everyone (incl. contractors) manages their own; finance/owner see all.
CREATE FUNCTION public.ow_my_team_member_ids(_org uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM public.team_members WHERE org_id = _org AND user_id = auth.uid()
$$;
CREATE POLICY own_or_finance ON public.time_entries FOR ALL TO authenticated
  USING (public.ow_can_see_costs(org_id) OR team_member_id IN (SELECT public.ow_my_team_member_ids(org_id)))
  WITH CHECK (public.ow_can_see_costs(org_id) OR (team_member_id IN (SELECT public.ow_my_team_member_ids(org_id)) AND status IN ('running', 'draft', 'submitted')));
CREATE POLICY own_or_finance ON public.expenses FOR ALL TO authenticated
  USING (public.ow_can_see_costs(org_id) OR team_member_id IN (SELECT public.ow_my_team_member_ids(org_id)))
  WITH CHECK (public.ow_can_see_costs(org_id) OR (team_member_id IN (SELECT public.ow_my_team_member_ids(org_id)) AND status = 'submitted'));
