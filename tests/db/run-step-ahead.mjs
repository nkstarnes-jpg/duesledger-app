// DuesLedger step-ahead batch (Dec 19, 2026) database-rule proof —
// runs the REAL migrations + seed.sql against an embedded WASM
// Postgres (PGlite), then exercises what migration 26 added:
//
//   * owners.paper_only: exists, defaults false, and a board member
//     can set/read it through the owners table's existing RLS (the
//     flag the print pack reads);
//   * the autopay double-charge guard
//     (payments_one_live_autopay_per_charge): the runner's insert
//     pattern, run twice against the same charge, is refused the
//     second time while the first payment is live (pending /
//     processing / succeeded) — the "run the cron twice" proof at
//     the layer that cannot be raced. A failed attempt frees the
//     charge for a retry; a manual (non-autopay) payment is never
//     blocked by the guard; a different charge is never blocked.
//   * the one-active-enrollment-per-unit index the webhook's
//     enrollment upsert rests on.
//
// No Supabase project, no network, $0.
// Run:  npm run test:stepahead     (from this directory)

import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const supabaseDir = join(here, '..', '..', 'supabase');

const db = new PGlite({ extensions: { citext, pgcrypto } });

const results = [];
function record(name, pass, evidence) {
  results.push({ name, pass, evidence });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}\n      ${evidence}`);
}
function check(name, cond, evidence) { record(name, !!cond, evidence); }

async function q(sql, params) {
  const r = await db.query(sql, params);
  return r.rows;
}
async function one(sql, params) { return (await q(sql, params))[0]; }

async function expectRefused(name, pattern, fn) {
  try {
    await fn();
    record(name, false, 'NOT refused — statement succeeded');
  } catch (e) {
    const msg = String(e.message || e).split('\n')[0];
    record(name, pattern.test(msg), `refused: "${msg}"`);
  }
}

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; // treasurer, seed assoc
const SEED_ASSOC = '11111111-1111-4111-8111-111111111111';

async function asUser(uid) {
  await db.exec(`reset role; set role authenticated;
    select set_config('duesledger.test_uid', '${uid}', false);`);
}
async function asService() {
  await db.exec(`reset role; set role service_role;
    select set_config('duesledger.test_uid', '', false);`);
}
async function asSuper() {
  await db.exec(`reset role;
    select set_config('duesledger.test_uid', '', false);`);
}

// ---------------------------------------------------------------- stub ----
const STUB_SQL = `
  create schema auth;
  create table auth.users (
    id uuid primary key,
    email text,
    raw_user_meta_data jsonb not null default '{}'::jsonb
  );
  create function auth.uid() returns uuid
    language sql stable
    as $$ select nullif(current_setting('duesledger.test_uid', true), '')::uuid $$;
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  grant usage on schema public, auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to public, anon, authenticated, service_role;
  alter default privileges in schema public
    grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public
    grant all on sequences to anon, authenticated, service_role;
`;
await db.exec(STUB_SQL);

// ------------------------------------------------------------ migrations --
const migrationFiles = readdirSync(join(supabaseDir, 'migrations'))
  .filter((f) => f.endsWith('.sql')).sort();
for (const f of migrationFiles) {
  try {
    await db.exec(readFileSync(join(supabaseDir, 'migrations', f), 'utf8'));
    record(`migration applies: ${f}`, true, 'applied cleanly');
  } catch (e) {
    record(`migration applies: ${f}`, false, String(e.message || e));
  }
}
check('step-ahead migration present (29 total with Questions, Invites + Invite www)',
  migrationFiles.length === 29 &&
    migrationFiles.includes('20261219000026_step_ahead_batch.sql'),
  `${migrationFiles.length} files`);

try {
  await db.exec(readFileSync(join(supabaseDir, 'seed.sql'), 'utf8'));
  record('seed.sql applies', true, 'applied cleanly');
} catch (e) {
  record('seed.sql applies', false, String(e.message || e));
}

// ---------------------------------------------------------------- setup ---
await q(`insert into auth.users (id, email, raw_user_meta_data) values
  ($1, 'a@example.com', '{"full_name":"User A"}')`, [A]);
await q(`insert into public.memberships
  (association_id, user_id, role, is_primary_contact, accepted_at, portal_login_status)
  values ($1, $2, 'treasurer', true, now(), 'active')`, [SEED_ASSOC, A]);

const unit1 = (await one(
  `select id from public.units where association_id = $1 and unit_label = 'Unit 1'`,
  [SEED_ASSOC])).id;
const unit2 = (await one(
  `select id from public.units where association_id = $1 and unit_label = 'Unit 2'`,
  [SEED_ASSOC])).id;
const owner1 = await one(
  `select id, paper_only from public.owners where unit_id = $1 and ownership_end is null`,
  [unit1]);
const schedule = await one(
  `select id from public.dues_schedules where association_id = $1 limit 1`,
  [SEED_ASSOC]);

// ------------------------------------------------------------- paper_only --
check('owners.paper_only exists and defaults to false',
  owner1.paper_only === false,
  `seed owner paper_only = ${owner1.paper_only}`);

await asUser(A);
await q(`update public.owners set paper_only = true where id = $1`, [owner1.id]);
const flagged = await one(
  `select paper_only from public.owners where id = $1`, [owner1.id]);
check('a board member can flag an owner paper-only through RLS',
  flagged.paper_only === true,
  `paper_only after board update = ${flagged.paper_only}`);
await q(`update public.owners set paper_only = false where id = $1`, [owner1.id]);
await asSuper();

// ------------------------------------------------- the autopay guard -----
await asService();
const charge1 = await one(
  `insert into public.charges
     (association_id, unit_id, schedule_id, period, amount,
      operating_portion, reserve_portion, due_date, status)
   values ($1, $2, $3, '2027-01', 250.00, 190.00, 60.00, '2027-01-01', 'open')
   returning id`, [SEED_ASSOC, unit1, schedule.id]);
const charge2 = await one(
  `insert into public.charges
     (association_id, unit_id, schedule_id, period, amount,
      operating_portion, reserve_portion, due_date, status)
   values ($1, $2, $3, '2027-01', 250.00, 190.00, 60.00, '2027-01-01', 'open')
   returning id`, [SEED_ASSOC, unit2, schedule.id]);

// Exactly the insert lib/autopay's runner performs per charge.
async function insertAutopayPayment(chargeId, unitId) {
  return one(
    `insert into public.payments
       (association_id, unit_id, owner_id, charge_id, method, status,
        amount, processing_fee, fee_disclosed_at, is_autopay,
        stripe_connect_account_id)
     values ($1, $2, $3, $4, 'ach', 'pending', 252.02, 2.02, now(), true,
             'acct_test_sunset')
     returning id`, [SEED_ASSOC, unitId, owner1.id, chargeId]);
}

const pay1 = await insertAutopayPayment(charge1.id, unit1);
check('first autopay payment for a charge is created',
  !!pay1.id, `payment ${pay1.id} pending`);

await expectRefused(
  'RUNNING THE RUNNER TWICE: second autopay payment for the same charge is refused while the first is pending',
  /payments_one_live_autopay_per_charge|duplicate key/,
  () => insertAutopayPayment(charge1.id, unit1));

await q(`update public.payments set status = 'processing' where id = $1`, [pay1.id]);
await expectRefused(
  'still refused while the first payment is processing',
  /payments_one_live_autopay_per_charge|duplicate key/,
  () => insertAutopayPayment(charge1.id, unit1));

await q(`update public.payments set status = 'failed' where id = $1`, [pay1.id]);
const pay2 = await insertAutopayPayment(charge1.id, unit1);
check('a failed attempt frees the charge — the retry is allowed',
  !!pay2.id, `retry payment ${pay2.id} created after failure`);

await q(`update public.payments set status = 'succeeded' where id = $1`, [pay2.id]);
await expectRefused(
  'a succeeded autopay payment blocks any further autopay charge for that charge, forever',
  /payments_one_live_autopay_per_charge|duplicate key/,
  () => insertAutopayPayment(charge1.id, unit1));

const manual = await one(
  `insert into public.payments
     (association_id, unit_id, owner_id, charge_id, method, status,
      amount, processing_fee, is_autopay)
   values ($1, $2, $3, $4, 'check', 'pending', 250.00, 0, false)
   returning id`, [SEED_ASSOC, unit1, owner1.id, charge1.id]);
check('the guard never blocks a manual payment for the same charge',
  !!manual.id, `manual check payment ${manual.id} created`);

const other = await insertAutopayPayment(charge2.id, unit2);
check('the guard is per-charge — another unit’s charge is unaffected',
  !!other.id, `autopay payment ${other.id} for Unit 2 created`);

// ---------------------------------------------- enrollment uniqueness -----
const enrollment = await one(
  `insert into public.autopay_enrollments
     (association_id, unit_id, owner_id, stripe_customer_id,
      stripe_payment_method_id, method, status)
   values ($1, $2, $3, 'cus_test_1', 'pm_test_1', 'ach', 'active')
   returning id`, [SEED_ASSOC, unit1, owner1.id]);
check('an active autopay enrollment can be created',
  !!enrollment.id, `enrollment ${enrollment.id}`);

await expectRefused(
  'a second ACTIVE enrollment for the same unit is refused (the webhook refreshes in place instead)',
  /autopay_one_active_per_unit|duplicate key/,
  () => one(
    `insert into public.autopay_enrollments
       (association_id, unit_id, owner_id, stripe_customer_id,
        stripe_payment_method_id, method, status)
     values ($1, $2, $3, 'cus_test_2', 'pm_test_2', 'ach', 'active')
     returning id`, [SEED_ASSOC, unit1, owner1.id]));

// ---------------------------------------------------------------- report ---
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
  console.log(`FAILED: ${failed.map((f) => f.name).join(' | ')}`);
  process.exit(1);
}
