-- Least privilege for External Calc tables.
-- RLS does not cover TRUNCATE/TRIGGER/REFERENCES; `anon` kept CRUD on supplier
-- without any policy for that role. No API route uses these privileges.
-- Reversible: see ROLLBACK block at the end (not executed by this migration).
-- Applied locally on 01/12/2026 with owner authorization; not propagated.

revoke truncate, trigger, references
  on table public.extcalc_supplier,
           public.extcalc_source_supplier,
           public.extcalc_price_snapshot,
           public.extcalc_tracked_model
  from anon, authenticated;

revoke insert, update, delete
  on table public.extcalc_supplier
  from anon;

comment on table public.extcalc_supplier is
  'External Calc suppliers. RLS tenant+role; DML only for authenticated roles.';

-- ROLLBACK (manual, requires owner authorization):
-- grant truncate, trigger, references on table public.extcalc_supplier,
--   public.extcalc_source_supplier, public.extcalc_price_snapshot,
--   public.extcalc_tracked_model to anon, authenticated;
-- grant insert, update, delete on table public.extcalc_supplier to anon;
