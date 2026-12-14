-- Otherwell Studio OS — Phases 2, 3 and 5: billing, procurement, intelligence.
-- The client portal is not used: proposals and approvals are recorded by staff, so the
-- anonymous access path (token links + security-definer portal function) is removed entirely.

DROP FUNCTION IF EXISTS public.ow_portal_estimate(text);
DROP TABLE IF EXISTS public.client_access_links;

/* ───────────── Billing settings ───────────── */

ALTER TABLE public.pricing_settings
  -- Disclosed client billing increment for time (centi-hours) and how time is rounded for billing.
  ADD COLUMN time_increment_ch int NOT NULL DEFAULT 25 CHECK (time_increment_ch BETWEEN 1 AND 100),
  ADD COLUMN time_rounding text NOT NULL DEFAULT 'nearest' CHECK (time_rounding IN ('none', 'nearest', 'up')),
  ADD COLUMN invoice_due_days int NOT NULL DEFAULT 30 CHECK (invoice_due_days BETWEEN 0 AND 120),
  -- Budget warnings at these shares of approved hours (ppm).
  ADD COLUMN budget_thresholds_ppm int[] NOT NULL DEFAULT '{750000,900000,1000000}',
  ADD COLUMN receipt_required_over_cents bigint NOT NULL DEFAULT 7500,
  -- The service-agreement template carries a "legal review required" watermark until the owner records
  -- that counsel has reviewed the terms.
  ADD COLUMN agreement_reviewed_by text NOT NULL DEFAULT '',
  ADD COLUMN agreement_reviewed_on date;

/* ───────────── Approved scope extensions ───────────── */

ALTER TABLE public.contract_lines
  -- A change-order line can amend an existing line (e.g. add hours to a capped line).
  ADD COLUMN amends_contract_line_id uuid REFERENCES public.contract_lines(id),
  ADD COLUMN billing_source text NOT NULL DEFAULT 'schedule' CHECK (billing_source IN ('schedule', 'time', 'retainer', 'expense')),
  ADD COLUMN unit_price_cents bigint NOT NULL DEFAULT 0,
  ADD COLUMN months int;

-- The payment schedule of the accepted proposal (and of accepted change orders), as billable milestones.
CREATE TABLE public.billing_milestones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  estimate_version_id uuid REFERENCES public.estimate_versions(id),
  label text NOT NULL,
  basis text NOT NULL CHECK (basis IN ('services', 'goods')),
  share_ppm int NOT NULL CHECK (share_ppm BETWEEN 0 AND 1000000),
  amount_cents bigint NOT NULL,
  trigger_text text NOT NULL DEFAULT '',
  sort int NOT NULL DEFAULT 0,
  is_final boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'invoiced', 'cancelled')),
  ready_at timestamptz,
  ready_by uuid,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX billing_milestones_project_idx ON public.billing_milestones (project_id) WHERE active;

/* ───────────── Change orders ───────────── */

ALTER TABLE public.change_orders
  ADD COLUMN title text NOT NULL DEFAULT '',
  ADD COLUMN category text NOT NULL DEFAULT 'other' CHECK (category IN (
    'additional_rooms', 'increased_area', 'extra_revisions', 'additional_meetings', 'furniture_substitution',
    'vendor_price_increase', 'additional_site_visits', 'expedited_work', 'new_requirements', 'scope_removal', 'other')),
  ADD COLUMN original_contract_cents bigint,
  ADD COLUMN revised_contract_cents bigint,
  ADD COLUMN tax_cents bigint NOT NULL DEFAULT 0,
  ADD COLUMN approval_id uuid REFERENCES public.approval_records(id),
  ADD COLUMN created_by uuid,
  ADD COLUMN submitted_at timestamptz;

CREATE TABLE public.change_order_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  change_order_id uuid NOT NULL REFERENCES public.change_orders(id) ON DELETE CASCADE,
  room_id uuid REFERENCES public.rooms(id) ON DELETE SET NULL,
  amends_contract_line_id uuid REFERENCES public.contract_lines(id),
  label text NOT NULL,
  description text NOT NULL DEFAULT '',
  bucket text NOT NULL CHECK (bucket IN ('services', 'goods', 'pass_through')),
  method public.ow_billing_method NOT NULL,
  role_code public.ow_role_code,
  hours_ch int NOT NULL DEFAULT 0,
  cap_hours_ch int,
  rate_cents bigint NOT NULL DEFAULT 0,
  -- Signed: negative lines remove scope.
  amount_cents bigint NOT NULL,
  tax_class public.ow_tax_class NOT NULL,
  sort int NOT NULL DEFAULT 0
);

CREATE FUNCTION public.ow_change_order_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE _s public.ow_change_order_status;
BEGIN
  SELECT status INTO _s FROM public.change_orders WHERE id = COALESCE(NEW.change_order_id, OLD.change_order_id);
  IF _s IS NOT NULL AND _s <> 'draft' THEN
    RAISE EXCEPTION 'lines of a submitted or decided change order are immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER change_order_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON public.change_order_lines
  FOR EACH ROW EXECUTE FUNCTION public.ow_change_order_line_guard();
-- A submitted change order may only change its status, decision time and the approval that decided it.
CREATE OR REPLACE FUNCTION public.ow_change_order_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'only draft change orders can be deleted' USING ERRCODE = 'P0001'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.status IN ('accepted', 'rejected', 'withdrawn') THEN
    RAISE EXCEPTION 'change order % is % and immutable', OLD.number, OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status = 'submitted' AND (to_jsonb(NEW) - ARRAY['status','decided_at','approval_id']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status','decided_at','approval_id']) THEN
    RAISE EXCEPTION 'a submitted change order cannot be edited' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status = 'submitted' AND NEW.status = 'draft' THEN
    RAISE EXCEPTION 'a submitted change order cannot return to draft; withdraw it and create a new one' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER change_orders_audit AFTER UPDATE OF status ON public.change_orders FOR EACH ROW EXECUTE FUNCTION public.ow_audit_row();

ALTER TABLE public.billing_milestones ADD COLUMN change_order_id uuid REFERENCES public.change_orders(id);

/* ───────────── Tasks and time ───────────── */

ALTER TABLE public.tasks
  ADD COLUMN description text NOT NULL DEFAULT '',
  ADD COLUMN due_date date,
  ADD COLUMN sort int NOT NULL DEFAULT 0,
  ADD COLUMN completed_at timestamptz,
  ADD CONSTRAINT tasks_status_check CHECK (status IN ('open', 'in_progress', 'done', 'cancelled'));

ALTER TABLE public.time_entries
  -- Timer state is held on the server so it survives refreshes and devices.
  ADD COLUMN segment_started_at timestamptz,
  ADD COLUMN accrued_seconds int NOT NULL DEFAULT 0 CHECK (accrued_seconds >= 0),
  ADD COLUMN rejection_reason text NOT NULL DEFAULT '',
  ADD COLUMN edited_reason text NOT NULL DEFAULT '';
-- "running" covers paused timers too: segment_started_at IS NULL while paused.

-- Once a time entry is on a live invoice its billing facts are frozen.
CREATE FUNCTION public.ow_time_entry_invoiced_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.invoice_time_entries WHERE time_entry_id = OLD.id AND active) THEN
    IF TG_OP = 'DELETE' OR NEW.billable_ch <> OLD.billable_ch OR NEW.billing_rate_cents <> OLD.billing_rate_cents
       OR NEW.billable <> OLD.billable OR NEW.status <> OLD.status OR NEW.contract_line_id IS DISTINCT FROM OLD.contract_line_id
       OR NEW.project_id <> OLD.project_id THEN
      RAISE EXCEPTION 'this time entry is on an invoice; void the invoice or issue a credit note' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER time_entries_invoiced_guard BEFORE UPDATE OR DELETE ON public.time_entries
  FOR EACH ROW EXECUTE FUNCTION public.ow_time_entry_invoiced_guard();

/* ───────────── Invoices ───────────── */

ALTER TABLE public.invoices
  ADD COLUMN kind text NOT NULL DEFAULT 'standard' CHECK (kind IN ('standard', 'deposit', 'milestone', 'hourly', 'retainer', 'expenses', 'change_order', 'final')),
  ADD COLUMN detail_mode text NOT NULL DEFAULT 'summary' CHECK (detail_mode IN ('summary', 'entries')),
  ADD COLUMN period_start date,
  ADD COLUMN period_end date,
  ADD COLUMN notes text NOT NULL DEFAULT '',
  ADD COLUMN tax_profile_id uuid REFERENCES public.tax_profiles(id),
  ADD COLUMN tax_jurisdiction text NOT NULL DEFAULT '',
  ADD COLUMN tax_rate_ppm int NOT NULL DEFAULT 0,
  ADD COLUMN tax_exempt_certificate text NOT NULL DEFAULT '',
  ADD COLUMN tax_exempt_authorized_by text NOT NULL DEFAULT '',
  ADD COLUMN void_reason text NOT NULL DEFAULT '',
  ADD COLUMN voided_at timestamptz,
  ADD COLUMN issued_by uuid,
  ADD COLUMN created_by uuid,
  ADD CONSTRAINT invoices_total_nonnegative CHECK (total_cents >= 0);

ALTER TABLE public.invoice_lines
  ADD COLUMN billing_milestone_id uuid REFERENCES public.billing_milestones(id),
  ADD COLUMN source_kind text NOT NULL DEFAULT 'contract' CHECK (source_kind IN ('milestone', 'time', 'retainer', 'expense', 'change_order', 'contract')),
  ADD COLUMN period_label text NOT NULL DEFAULT '',
  ADD COLUMN sort int NOT NULL DEFAULT 0,
  ADD COLUMN detail jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Issued invoices: only status, paid amount and void details may change, and only along valid paths.
CREATE OR REPLACE FUNCTION public.ow_invoice_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'issued invoices cannot be deleted; void them' USING ERRCODE = 'P0001'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.status = 'draft' THEN RETURN NEW; END IF;
  IF OLD.status = 'void' THEN RAISE EXCEPTION 'void invoices are final' USING ERRCODE = 'P0001'; END IF;
  IF NEW.status = 'draft' THEN RAISE EXCEPTION 'an issued invoice cannot return to draft' USING ERRCODE = 'P0001'; END IF;
  IF NEW.status = 'void' AND OLD.paid_cents > 0 THEN
    RAISE EXCEPTION 'invoice % has payments applied; issue a credit note instead of voiding', OLD.number USING ERRCODE = 'P0001';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status','paid_cents','void_reason','voided_at']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status','paid_cents','void_reason','voided_at']) THEN
    RAISE EXCEPTION 'issued invoice % is immutable; void it or issue a credit note', OLD.number USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;

-- One claim per billable item across live invoices (milestones, retainer months, expenses, change-order lines).
CREATE TABLE public.invoice_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('milestone', 'retainer', 'expense', 'change_order_line')),
  item_key text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX invoice_claims_once ON public.invoice_claims (org_id, kind, item_key) WHERE active;

-- Claims and time links of an issued invoice are released only by voiding it.
CREATE FUNCTION public.ow_invoice_link_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE _s public.ow_invoice_status;
BEGIN
  IF TG_TABLE_NAME = 'invoice_claims' THEN
    SELECT status INTO _s FROM public.invoices WHERE id = OLD.invoice_id;
  ELSE
    SELECT i.status INTO _s FROM public.invoices i JOIN public.invoice_lines l ON l.invoice_id = i.id WHERE l.id = OLD.invoice_line_id;
  END IF;
  IF _s IS NOT NULL AND _s NOT IN ('draft', 'void') THEN
    RAISE EXCEPTION 'items on an issued invoice stay claimed until the invoice is voided' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF _s = 'void' AND NEW.active THEN
    RAISE EXCEPTION 'a void invoice cannot reclaim items' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER invoice_claims_guard BEFORE UPDATE OR DELETE ON public.invoice_claims FOR EACH ROW EXECUTE FUNCTION public.ow_invoice_link_guard();
CREATE TRIGGER invoice_time_entries_guard BEFORE UPDATE OR DELETE ON public.invoice_time_entries FOR EACH ROW EXECUTE FUNCTION public.ow_invoice_link_guard();

/* ───────────── Payments, deposits, refunds, credits ───────────── */

ALTER TABLE public.payments ADD COLUMN note text NOT NULL DEFAULT '', ADD COLUMN project_id uuid REFERENCES public.projects(id);

ALTER TABLE public.credit_notes
  ADD COLUMN project_id uuid REFERENCES public.projects(id),
  ADD COLUMN bucket text NOT NULL DEFAULT 'goods' CHECK (bucket IN ('services', 'goods', 'pass_through')),
  ADD COLUMN tax_class public.ow_tax_class NOT NULL DEFAULT 'merchandise',
  ADD COLUMN tax_rate_ppm int NOT NULL DEFAULT 0,
  ADD COLUMN purchase_order_item_id uuid REFERENCES public.purchase_order_items(id),
  ADD COLUMN returned_quantity int NOT NULL DEFAULT 0,
  ADD COLUMN issued_by uuid;

CREATE TABLE public.refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES public.clients(id),
  payment_id uuid REFERENCES public.payments(id),
  credit_note_id uuid REFERENCES public.credit_notes(id),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  refunded_on date NOT NULL,
  method text NOT NULL,
  reference text NOT NULL DEFAULT '',
  note text NOT NULL DEFAULT '',
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((payment_id IS NULL) <> (credit_note_id IS NULL))
);
CREATE TRIGGER refunds_immutable BEFORE UPDATE OR DELETE ON public.refunds FOR EACH ROW EXECUTE FUNCTION public.ow_forbid_change();

-- Unapplied funds of a payment or credit note = amount − allocations − refunds. Never negative.
CREATE FUNCTION public.ow_source_used(_payment uuid, _credit uuid) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT sum(amount_cents) FROM public.payment_allocations
                   WHERE (payment_id = _payment AND _payment IS NOT NULL) OR (credit_note_id = _credit AND _credit IS NOT NULL)), 0)
       + COALESCE((SELECT sum(amount_cents) FROM public.refunds
                   WHERE (payment_id = _payment AND _payment IS NOT NULL) OR (credit_note_id = _credit AND _credit IS NOT NULL)), 0)
$$;

CREATE OR REPLACE FUNCTION public.ow_allocation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  _inv public.invoices;
  _source_total bigint;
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
  ELSE
    SELECT amount_cents + tax_cents INTO _source_total FROM public.credit_notes WHERE id = NEW.credit_note_id FOR UPDATE;
  END IF;
  IF public.ow_source_used(NEW.payment_id, NEW.credit_note_id) + NEW.amount_cents > _source_total THEN
    RAISE EXCEPTION 'allocation exceeds the unapplied funds' USING ERRCODE = 'P0001';
  END IF;
  UPDATE public.invoices
     SET paid_cents = paid_cents + NEW.amount_cents,
         status = CASE WHEN paid_cents + NEW.amount_cents = total_cents THEN 'paid'::public.ow_invoice_status ELSE 'partially_paid'::public.ow_invoice_status END
   WHERE id = NEW.invoice_id;
  RETURN NEW;
END $$;

CREATE FUNCTION public.ow_refund_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE _source_total bigint;
BEGIN
  IF NEW.payment_id IS NOT NULL THEN
    SELECT amount_cents INTO _source_total FROM public.payments WHERE id = NEW.payment_id FOR UPDATE;
  ELSE
    SELECT amount_cents + tax_cents INTO _source_total FROM public.credit_notes WHERE id = NEW.credit_note_id FOR UPDATE;
  END IF;
  IF public.ow_source_used(NEW.payment_id, NEW.credit_note_id) + NEW.amount_cents > _source_total THEN
    RAISE EXCEPTION 'refund exceeds the unapplied funds' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER refunds_guard BEFORE INSERT ON public.refunds FOR EACH ROW EXECUTE FUNCTION public.ow_refund_guard();

/* ───────────── Furniture: confidential costs in their own table ───────────── */

CREATE TABLE public.furniture_product_costs (
  product_id uuid PRIMARY KEY REFERENCES public.furniture_products(id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  trade_price_cents bigint,
  acquisition_cost_cents bigint,
  markup_ppm int,
  cost_notes text NOT NULL DEFAULT ''
);
INSERT INTO public.furniture_product_costs (product_id, org_id, trade_price_cents, acquisition_cost_cents, markup_ppm)
  SELECT id, org_id, trade_price_cents, acquisition_cost_cents, markup_ppm FROM public.furniture_products;
ALTER TABLE public.furniture_products
  DROP COLUMN trade_price_cents,
  DROP COLUMN acquisition_cost_cents,
  DROP COLUMN markup_ppm,
  ADD COLUMN category text NOT NULL DEFAULT '',
  ADD COLUMN image_attachment_id uuid REFERENCES public.attachments(id),
  ADD COLUMN contract_line_id uuid REFERENCES public.contract_lines(id),
  ADD COLUMN client_approval_id uuid REFERENCES public.approval_records(id),
  ADD COLUMN owner_approval_id uuid REFERENCES public.approval_records(id),
  ADD COLUMN notes text NOT NULL DEFAULT '',
  ADD COLUMN archived boolean NOT NULL DEFAULT false,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
CREATE TRIGGER furniture_product_costs_audit AFTER INSERT OR UPDATE OR DELETE ON public.furniture_product_costs FOR EACH ROW EXECUTE FUNCTION public.ow_audit_row();

ALTER TABLE public.fabrication_estimates
  ADD COLUMN status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'proposed', 'client_approved', 'committed', 'complete', 'cancelled')),
  ADD COLUMN client_price_cents bigint NOT NULL DEFAULT 0,
  ADD COLUMN design_fee_cents bigint NOT NULL DEFAULT 0,
  ADD COLUMN notes text NOT NULL DEFAULT '',
  ADD COLUMN waste_ppm int NOT NULL DEFAULT 0,
  ADD COLUMN warranty_ppm int NOT NULL DEFAULT 0,
  ADD COLUMN snapshot_id uuid REFERENCES public.document_snapshots(id),
  ADD COLUMN client_approval_id uuid REFERENCES public.approval_records(id),
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
CREATE TRIGGER fabrication_estimates_audit AFTER UPDATE OF status ON public.fabrication_estimates FOR EACH ROW EXECUTE FUNCTION public.ow_audit_row();

ALTER TABLE public.purchase_orders
  ADD COLUMN notes text NOT NULL DEFAULT '',
  ADD COLUMN confirmation_ref text NOT NULL DEFAULT '',
  ADD COLUMN expected_on date,
  ADD COLUMN ordered_at timestamptz,
  ADD COLUMN created_by uuid;
ALTER TABLE public.purchase_order_items
  ADD COLUMN returned_quantity int NOT NULL DEFAULT 0 CHECK (returned_quantity >= 0),
  ADD COLUMN backordered boolean NOT NULL DEFAULT false,
  ADD COLUMN client_price_cents bigint NOT NULL DEFAULT 0,
  ADD CONSTRAINT po_items_received_le_qty CHECK (received_quantity <= quantity),
  ADD CONSTRAINT po_items_returned_le_received CHECK (returned_quantity <= received_quantity);
CREATE TRIGGER purchase_orders_audit AFTER UPDATE OF status ON public.purchase_orders FOR EACH ROW EXECUTE FUNCTION public.ow_audit_row();

ALTER TABLE public.supplier_bills
  ADD COLUMN team_member_id uuid REFERENCES public.team_members(id),
  ADD COLUMN category text NOT NULL DEFAULT 'merchandise',
  ADD COLUMN bill_date date,
  ADD COLUMN notes text NOT NULL DEFAULT '',
  ADD COLUMN attachment_id uuid REFERENCES public.attachments(id);
-- A contractor invoice or supplier bill needs a counterparty: a vendor, or a team member.
ALTER TABLE public.supplier_bills ALTER COLUMN vendor_id DROP NOT NULL;
ALTER TABLE public.supplier_bills ADD CONSTRAINT supplier_bills_party CHECK (vendor_id IS NOT NULL OR team_member_id IS NOT NULL);
ALTER TABLE public.supplier_bills DROP CONSTRAINT supplier_bills_org_id_vendor_id_bill_number_key;
CREATE UNIQUE INDEX supplier_bills_unique ON public.supplier_bills (org_id, COALESCE(vendor_id, team_member_id), bill_number);

ALTER TABLE public.expenses
  ADD COLUMN purchase_order_id uuid REFERENCES public.purchase_orders(id),
  ADD COLUMN decided_by uuid,
  ADD COLUMN rejection_reason text NOT NULL DEFAULT '',
  ADD COLUMN created_by uuid;
CREATE TRIGGER expenses_audit AFTER UPDATE OR DELETE ON public.expenses FOR EACH ROW EXECUTE FUNCTION public.ow_audit_row();

/* ───────────── Team ───────────── */

ALTER TABLE public.team_members
  ADD COLUMN email text NOT NULL DEFAULT '',
  ADD COLUMN notes text NOT NULL DEFAULT '',
  ADD COLUMN availability text NOT NULL DEFAULT '';

/* ───────────── Clients and projects ───────────── */

ALTER TABLE public.clients ADD COLUMN billing_address text NOT NULL DEFAULT '', ADD COLUMN billing_email text NOT NULL DEFAULT '';

ALTER TABLE public.projects
  ADD COLUMN completed_at timestamptz,
  ADD COLUMN reconciliation_snapshot_id uuid REFERENCES public.document_snapshots(id);

/* ───────────── Notifications, automation, AI ───────────── */

ALTER TABLE public.notifications ADD COLUMN dedupe_key text, ADD COLUMN link text NOT NULL DEFAULT '';
CREATE UNIQUE INDEX notifications_dedupe ON public.notifications (org_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

CREATE TABLE public.automation_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  rule text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, rule)
);
CREATE TRIGGER automation_rules_audit AFTER UPDATE ON public.automation_rules FOR EACH ROW EXECUTE FUNCTION public.ow_audit_row();

ALTER TABLE public.automation_runs
  ADD COLUMN entity text,
  ADD COLUMN entity_id uuid,
  ADD COLUMN result jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE public.ai_recommendations DROP CONSTRAINT ai_recommendations_source_check;
ALTER TABLE public.ai_recommendations
  ADD CONSTRAINT ai_recommendations_source_check CHECK (source IN ('built_in', 'manual_import', 'api')),
  ADD COLUMN title text NOT NULL DEFAULT '',
  ADD COLUMN applied_change jsonb,
  ADD COLUMN decision_note text NOT NULL DEFAULT '';

/* ───────────── RLS for new tables ───────────── */

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['billing_milestones','change_order_lines','invoice_claims','refunds','furniture_product_costs','automation_rules'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon', t);
    EXECUTE format('GRANT ALL ON public.%I TO service_role', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated', t);
  END LOOP;
  -- Client-facing amounts: staff may read; owner / finance write.
  FOREACH t IN ARRAY ARRAY['billing_milestones','automation_rules'] LOOP
    EXECUTE format('CREATE POLICY staff_read ON public.%I FOR SELECT TO authenticated USING (public.ow_is_staff(org_id))', t);
    EXECUTE format('CREATE POLICY finance_write ON public.%I FOR ALL TO authenticated USING (public.ow_can_see_costs(org_id)) WITH CHECK (public.ow_can_see_costs(org_id))', t);
  END LOOP;
  -- Change orders are drafted by the design team.
  EXECUTE 'CREATE POLICY staff_all ON public.change_order_lines FOR ALL TO authenticated USING (public.ow_is_staff(org_id)) WITH CHECK (public.ow_is_staff(org_id))';
  -- Money movements and supplier costs.
  FOREACH t IN ARRAY ARRAY['invoice_claims','refunds','furniture_product_costs'] LOOP
    EXECUTE format('CREATE POLICY finance_all ON public.%I FOR ALL TO authenticated USING (public.ow_can_see_costs(org_id)) WITH CHECK (public.ow_can_see_costs(org_id))', t);
  END LOOP;
END $$;

-- Notifications are personal (or org-wide when user_id is null).
DROP POLICY staff_all ON public.notifications;
CREATE POLICY own_notifications ON public.notifications FOR ALL TO authenticated
  USING (public.ow_is_staff(org_id) AND (user_id IS NULL OR user_id = auth.uid()))
  WITH CHECK (public.ow_is_staff(org_id));

-- Contractors and junior designers may log their own time and expenses (policy own_or_finance from 0002);
-- they need to read the projects they work on, but never costs. Read-only on projects/rooms/tasks/contract lines.
CREATE FUNCTION public.ow_is_member(_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.ow_has_role(_org, ARRAY['owner','design_manager','designer','junior_designer','financial_admin','contractor']::public.ow_role[])
$$;
REVOKE ALL ON FUNCTION public.ow_is_member(uuid) FROM public;
GRANT EXECUTE ON FUNCTION public.ow_is_member(uuid) TO authenticated, service_role;
CREATE POLICY contractor_read ON public.projects FOR SELECT TO authenticated USING (public.ow_is_member(org_id));
CREATE POLICY contractor_read ON public.tasks FOR SELECT TO authenticated USING (public.ow_is_member(org_id));
CREATE POLICY contractor_read ON public.team_members FOR SELECT TO authenticated USING (public.ow_is_member(org_id));
