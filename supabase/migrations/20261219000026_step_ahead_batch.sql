-- DuesLedger — Migration 26: step-ahead batch (Dec 19, 2026)
--
-- Three small, deliberate changes:
--
-- 1. owners.paper_only — the board flags an owner who does not use
--    email ("no email — paper only"). The print pack (statements and
--    late notices for exactly these owners) reads this flag. It rides
--    the owners table's existing RLS: board members already update
--    owner rows; owners read their own row and simply see the flag.
--
-- 2. The autopay double-charge guard, as a database fact. Autopay
--    charges are created ONE PER CHARGE (payments.charge_id set,
--    is_autopay true). This partial unique index refuses a second
--    live autopay payment for the same charge while one is in flight
--    (pending/processing) or has succeeded — so even if the daily
--    cron, a board "run now" click, and a retry all fire at once, a
--    charge can never be collected twice by autopay. A failed,
--    returned, or canceled attempt does NOT block a later retry.
--
-- 3. Nothing else. No add-on or upsell machinery is created by this
--    migration, by standing product rule (Dec 19, 2026): everything
--    is included in the $39.

alter table public.owners
  add column paper_only boolean not null default false;

create unique index payments_one_live_autopay_per_charge
  on public.payments (charge_id)
  where is_autopay
    and charge_id is not null
    and status in ('pending', 'processing', 'succeeded');
