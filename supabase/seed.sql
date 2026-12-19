-- DuesLedger — seed.sql
-- ============================================================================
-- SAMPLE DATA — FICTIONAL. "Sunset Palms Condos" does not exist. Every name,
-- email, and balance below is invented for local development and demos.
-- Never run this against a production project.
-- ============================================================================
-- Runs after migrations on `supabase db reset` (local) as the postgres role.
-- It creates the association, its two system funds, a dues schedule, 32
-- units with owners, and the two opening-balance ledger entries that give
-- the dashboard its balances:
--   Operating $12,840.00 · Reserve $38,250.00 · dues $250/mo/unit
-- To look at it in the app: sign up in the app first, then run
-- supabase/link-sample-user.sql (see app README).

-- This file assumes empty tables (`supabase db reset` recreates the whole
-- database before seeding). Re-running it manually against a database that
-- already has the sample data will fail on the fixed UUIDs below — that
-- is intentional, so sample data is never silently duplicated.

insert into public.associations (
  id, legal_name, display_name, association_type,
  address_line, city, state, zip, fiscal_year_start_month,
  state_of_incorporation, subscription_status
) values (
  '11111111-1111-4111-8111-111111111111',
  'Sunset Palms Condominium Association, Inc. (SAMPLE)',
  'Sunset Palms Condos',
  'condo',
  '4200 Palm Breeze Way', 'Tampa', 'FL', '33611', 1,
  'FL', 'pilot'
);

insert into public.funds (id, association_id, fund_type, name, is_system) values
  ('22222222-2222-4222-8222-222222222222',
   '11111111-1111-4111-8111-111111111111', 'operating', 'Operating', true),
  ('33333333-3333-4333-8333-333333333333',
   '11111111-1111-4111-8111-111111111111', 'reserve',   'Reserve',   true);

insert into public.dues_schedules (
  association_id, name, amount_per_unit, cadence,
  operating_portion, reserve_portion, effective_from, late_fee_rule
) values (
  '11111111-1111-4111-8111-111111111111',
  '2026 regular assessment (SAMPLE)',
  250.00, 'monthly', 190.00, 60.00, '2026-01-01',
  '{"grace_days": 10, "fee_type": "flat", "fee_amount": 25}'::jsonb
);

-- 32 units + their current owners (all SAMPLE people).
with names as (
  select unnest(array[
    'Marjorie Ellison','Robert Calloway','Dana Whitfield','James Okafor',
    'Patricia Lindqvist','Tom Bergeron','Sandra Milosevic','Kevin Driscoll',
    'Angela Ferraro','David Nakamura','Ruth Goldstein','Miguel Herrera',
    'Carol Ann Pruitt','Steven Kowalczyk','Janet Mwangi','Paul Desjardins',
    'Linda Chao','Frank Delgado','Barbara Kessler','Omar Haddad',
    'Nancy Beaumont','George Papas','Irene Kowalski','Walter Simms',
    'Gloria Anaya','Henry Osei','Phyllis Marchetti','Victor Lindgren',
    'Doris Whitaker','Sam Castellano','Helen Vogt','Raymond Osei-Bonsu'
  ]) as display_name, generate_series(1, 32) as n
),
new_units as (
  insert into public.units (association_id, unit_label, building)
  select '11111111-1111-4111-8111-111111111111',
         'Unit ' || n,
         case when n <= 16 then 'Building A' else 'Building B' end
  from names
  returning id, unit_label
)
insert into public.owners (
  association_id, unit_id, display_name, email, phone, mailing_address,
  ownership_start
)
select
  '11111111-1111-4111-8111-111111111111',
  u.id,
  nm.display_name,
  lower(replace(nm.display_name, ' ', '.')) || '@example.com',
  '(813) 555-01' || lpad(nm.n::text, 2, '0'),
  '4200 Palm Breeze Way, Unit ' || nm.n || ', Tampa, FL 33611',
  '2025-06-01'::date
from names nm
join new_units u on u.unit_label = 'Unit ' || nm.n;

-- The two opening balances that the dashboard shows. Association-level
-- entries (unit_id null): the association's own cash position per fund at
-- book opening. Source marked 'seed' so nobody mistakes them for live data.
insert into public.ledger_entries (
  association_id, fund_id, unit_id, entry_type, amount, memo, source_type
) values
  ('11111111-1111-4111-8111-111111111111',
   '22222222-2222-4222-8222-222222222222', null, 'opening_balance',
   12840.00, 'SAMPLE opening balance — Operating', 'seed'),
  ('11111111-1111-4111-8111-111111111111',
   '33333333-3333-4333-8333-333333333333', null, 'opening_balance',
   38250.00, 'SAMPLE opening balance — Reserve', 'seed');

-- ---------------------------------------------------------------------------
-- Phase 3 seed: a SAMPLE reserve study with three components, and one
-- SAMPLE document row. The numbers are chosen so the funded picture is
-- checkable by hand: required total $61,700 against the $38,250 reserve
-- balance = 61.99% funded, $23,450 short. (A real study is prepared by
-- a licensed firm; the app only tracks it — see DATA_MODEL §12.)
-- ---------------------------------------------------------------------------

insert into public.reserve_studies (
  id, association_id, study_type, study_date, next_due_date, prepared_by
) values (
  'a0000000-0000-4000-8000-000000000001',
  '11111111-1111-4111-8111-111111111111',
  'traditional', '2025-06-01', '2028-06-01',
  'Suncoast Reserve Advisors (SAMPLE)'
)
on conflict (id) do nothing;

insert into public.reserve_components (
  id, study_id, association_id, fund_id, name,
  useful_life_years, remaining_life_years, replacement_cost,
  required_balance
) values
  ('a0000000-0000-4000-8000-000000000011',
   'a0000000-0000-4000-8000-000000000001',
   '11111111-1111-4111-8111-111111111111',
   '33333333-3333-4333-8333-333333333333',
   'Roof', 25, 9, 450000, 30000),
  ('a0000000-0000-4000-8000-000000000012',
   'a0000000-0000-4000-8000-000000000001',
   '11111111-1111-4111-8111-111111111111',
   '33333333-3333-4333-8333-333333333333',
   'Paving', 15, 6, 120000, 18500),
  ('a0000000-0000-4000-8000-000000000013',
   'a0000000-0000-4000-8000-000000000001',
   '11111111-1111-4111-8111-111111111111',
   '33333333-3333-4333-8333-333333333333',
   'Paint & waterproofing', 8, 3, 64000, 13200)
on conflict (id) do nothing;

insert into public.documents (
  id, association_id, category, title, storage_key,
  visibility, uploaded_by_user_id
) values (
  'a0000000-0000-4000-8000-000000000021',
  '11111111-1111-4111-8111-111111111111',
  'reserve_study', 'Reserve Study 2025 (SAMPLE)',
  'sample/reserve-study-2025.pdf',
  'board_only', null
)
on conflict (id) do nothing;
