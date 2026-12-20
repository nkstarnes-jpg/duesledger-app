// DuesLedger Phase 2 database-rule proof — runs the REAL migrations
// (../../supabase/migrations, unmodified) + seed.sql against an embedded
// WASM Postgres (PGlite), then exercises the Phase 2 money path:
// charge generation (monthly + quarterly, idempotent), the payment
// state machine, duplicate-webhook idempotency, a forced ACH return,
// late fees (flat + percent-with-cap), delinquency ageing, a manual
// check payment, reconciliation (matched, then a planted mismatch),
// and RLS on the new tables. No Supabase project, no Stripe account,
// no network, $0. The Stripe layer is simulated exactly the way the
// webhook route drives it: payment rows inserted as service_role and
// transitions applied through apply_payment_transition.
//
// The only stub is what Supabase itself provides in production (same as
// the Phase 1 harness): auth schema/users/uid(), the API roles, and
// Supabase-style default privileges.
//
// Run:  npm install && npm run test:phase2     (from this directory)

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
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; // treasurer, own assoc
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; // owner of Unit 1 (seed)
const SEED_ASSOC = '11111111-1111-4111-8111-111111111111';
const SEED_OP_FUND = '22222222-2222-4222-8222-222222222222';
const SEED_RES_FUND = '33333333-3333-4333-8333-333333333333';

async function asUser(uid) {
  await db.exec(`reset role; set role authenticated;
    select set_config('duesledger.test_uid', '${uid}', false);`);
}
async function asService() {
  await db.exec(`reset role; set role service_role;
    select set_config('duesledger.test_uid', '', false);`);
}
async function asAnon() {
  await db.exec(`reset role; set role anon;
    select set_config('duesledger.test_uid', '', false);`);
}
async function asSuper() {
  await db.exec(`reset role;
    select set_config('duesledger.test_uid', '', false);`);
}

// ---------------------------------------------------------------- stub ----
await db.exec(`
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
`);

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
const phase2MigrationFiles = [
  '20261218000007_payments.sql',
  '20261218000008_payment_functions.sql',
  '20261218000009_payments_rls.sql',
];
check('all 3 Phase 2 migrations present (29 total with Phases 3–5, Stage 2, Questions, Invites + Invite www)',
  migrationFiles.length === 29 &&
    phase2MigrationFiles.every((f) => migrationFiles.includes(f)),
  `${migrationFiles.length} files`);

try {
  await db.exec(readFileSync(join(supabaseDir, 'seed.sql'), 'utf8'));
  record('seed.sql applies', true, 'applied cleanly');
} catch (e) {
  record('seed.sql applies', false, String(e.message || e));
}

// ---------------------------------------------------------------- setup ---
await q(`insert into auth.users (id, email, raw_user_meta_data) values
  ($1, 'a@example.com', '{"full_name":"User A"}'),
  ($2, 'b@example.com', '{"full_name":"User B"}'),
  ($3, 'c@example.com', '{"full_name":"User C"}')`, [A, B, C]);
await q(`insert into public.memberships
  (association_id, user_id, role, is_primary_contact, accepted_at, portal_login_status)
  values ($1, $2, 'treasurer', true, now(), 'active')`, [SEED_ASSOC, A]);

async function unitId(label, assoc = SEED_ASSOC) {
  return (await one(
    `select id from public.units where association_id = $1 and unit_label = $2`,
    [assoc, label])).id;
}
async function ownerId(unit) {
  return (await one(
    `select id from public.owners where unit_id = $1 and ownership_end is null`,
    [unit])).id;
}
async function chargeFor(unit, period) {
  return one(
    `select id, amount::text as amount, operating_portion::text as op,
            reserve_portion::text as res, due_date::text as due_date,
            status::text as status
       from public.charges where unit_id = $1 and period = $2`,
    [unit, period]);
}
async function chargeStatus(chargeId) {
  return (await one(
    'select status::text as s from public.charges where id = $1',
    [chargeId])).s;
}
async function unitBalance(unit) {
  return (await one(
    'select balance::text as b from public.unit_balances where unit_id = $1',
    [unit])).b;
}
async function fundBalance(fundId) {
  return (await one(
    'select balance::text as b from public.fund_balances where fund_id = $1',
    [fundId])).b;
}

const unit1 = await unitId('Unit 1');
const unit2 = await unitId('Unit 2');
const unit3 = await unitId('Unit 3');
const unit4 = await unitId('Unit 4');
const unit5 = await unitId('Unit 5');
const owner1 = await ownerId(unit1);

// C is Unit 1's owner (portal link) and an owner-role member.
await asSuper();
await q(`update public.owners set portal_user_id = $1 where id = $2`, [C, owner1]);
await q(`insert into public.memberships (association_id, user_id, role, portal_login_status)
         values ($1, $2, 'owner', 'active')`, [SEED_ASSOC, C]);
// The seed association has a (test) Connect account; cards stay OFF until
// the create_owner_payment section turns them on.
await q(`update public.associations
         set stripe_connect_account_id = 'acct_test_sunset'
         where id = $1`, [SEED_ASSOC]);

// ------------------------------------------------- fee disclosure guard ---
await asService();
await expectRefused(
  'a Stripe payment cannot exist without fee_disclosed_at',
  /check constraint/,
  () => q(`insert into public.payments
    (association_id, unit_id, owner_id, method, stripe_payment_intent_id,
     stripe_connect_account_id, amount, processing_fee, status)
    values ($1, $2, $3, 'ach', 'pi_nofee', 'acct_test_sunset', 252.02, 2.02, 'pending')`,
    [SEED_ASSOC, unit1, owner1]));

// ------------------------------------------------------ charge generation -
await asUser(A);
const gen1 = (await one(
  `select public.generate_charges($1, '2026-01') as r`, [SEED_ASSOC])).r;
check('generate_charges 2026-01: 32 charges, $8,000 total',
  gen1.created === 32 && gen1.skipped === 0 && gen1.total_amount === 8000,
  JSON.stringify(gen1));

const janCharge1 = await chargeFor(unit1, '2026-01');
check('charge shape: $250 split $190 operating / $60 reserve, due Jan 1, open',
  janCharge1.amount === '250.00' && janCharge1.op === '190.00' &&
    janCharge1.res === '60.00' && janCharge1.due_date === '2026-01-01' &&
    janCharge1.status === 'open',
  JSON.stringify(janCharge1));
check('fund balances after Jan charges: operating 18920.00, reserve 40170.00',
  (await fundBalance(SEED_OP_FUND)) === '18920.00' &&
    (await fundBalance(SEED_RES_FUND)) === '40170.00',
  `operating=${await fundBalance(SEED_OP_FUND)} reserve=${await fundBalance(SEED_RES_FUND)}`);

const gen1b = (await one(
  `select public.generate_charges($1, '2026-01') as r`, [SEED_ASSOC])).r;
check('re-running generation creates nothing twice (idempotent)',
  gen1b.created === 0 && gen1b.skipped === 32 &&
    (await fundBalance(SEED_OP_FUND)) === '18920.00',
  JSON.stringify(gen1b));

await asUser(B);
await expectRefused('a non-board member cannot generate charges',
  /only a board member/,
  () => q(`select public.generate_charges($1, '2026-01')`, [SEED_ASSOC]));

await asUser(A);
await q(`update public.units set dues_amount_override = 300.00 where id = $1`, [unit5]);
const gen2 = (await one(
  `select public.generate_charges($1, '2026-02') as r`, [SEED_ASSOC])).r;
const febCharge5 = await chargeFor(unit5, '2026-02');
check('unit override: Unit 5 Feb charge is $300, split scaled to $228 / $72',
  gen2.created === 32 && febCharge5.amount === '300.00' &&
    febCharge5.op === '228.00' && febCharge5.res === '72.00',
  `gen=${JSON.stringify(gen2)} charge=${JSON.stringify(febCharge5)}`);

// ------------------------------------------------------------ payments ----
// Helpers that mirror the webhook route: rows are written as
// service_role; transitions go through the state machine.
async function insertPayment({ unit, owner, charge, pi, amount = 252.02, fee = 2.02, connect = 'acct_test_sunset' }) {
  await asService();
  return (await one(
    `insert into public.payments
       (association_id, unit_id, owner_id, charge_id, method,
        stripe_payment_intent_id, stripe_connect_account_id, amount,
        processing_fee, fee_disclosed_at, status)
     values ($1, $2, $3, $4, 'ach', $5, $6, $7, $8, now(), 'pending')
     returning id`,
    [SEED_ASSOC, unit, owner, charge, pi, connect, amount, fee])).id;
}
async function transition(id, status, code = null, reason = null, eventId = null) {
  await asService();
  return (await one(
    `select public.apply_payment_transition($1, $2::payment_status, $3, $4, $5) as r`,
    [id, status, code, reason, eventId])).r;
}
async function paymentEntries(paymentId) {
  return q(
    `select entry_type::text as t, amount::text as amount,
            reverses_entry_id is not null as is_reversal
       from public.ledger_entries
      where source_type = 'payment' and source_id = $1
      order by created_at`, [paymentId]);
}

const janCharge2 = await chargeFor(unit2, '2026-01');
const janCharge3 = await chargeFor(unit3, '2026-01');
const janCharge4 = await chargeFor(unit4, '2026-01');

// --- success path (Unit 1, January) ---
const pay1 = await insertPayment({ unit: unit1, owner: owner1, charge: janCharge1.id, pi: 'pi_test_001' });
const t1a = await transition(pay1, 'processing');
const t1b = await transition(pay1, 'succeeded');
const pay1Entries = await paymentEntries(pay1);
check('payment success: processing -> succeeded, posting writes 2 entries',
  t1a.applied === true && t1b.applied === true &&
    t1b.posting.posted === true && t1b.posting.entries === 2 &&
    pay1Entries.length === 2,
  `t=${JSON.stringify(t1b)} entries=${JSON.stringify(pay1Entries)}`);
check('payment 1 split: -$190 operating / -$60 reserve; Jan charge paid; unit owes Feb only ($250)',
  (await chargeStatus(janCharge1.id)) === 'paid' &&
    (await unitBalance(unit1)) === '250.00',
  `charge=${await chargeStatus(janCharge1.id)} unit1=${await unitBalance(unit1)}`);

// --- duplicate webhook replay: the same transition must never re-post ---
const t1dup = await transition(pay1, 'succeeded');
await asSuper();
const repost = (await one(
  `select public.post_payment_to_ledger($1) as r`, [pay1])).r;
const pay1EntriesAfter = await paymentEntries(pay1);
check('duplicate transition is a no-op and a direct re-post is refused by posted_at',
  t1dup.applied === false && t1dup.reason === 'already_in_status' &&
    repost.posted === false && repost.reason === 'already_posted' &&
    pay1EntriesAfter.length === 2,
  `dup=${JSON.stringify(t1dup)} repost=${JSON.stringify(repost)} entries=${pay1EntriesAfter.length}`);

await asService();
await q(`insert into public.stripe_events (id, event_type, payload)
         values ('evt_dup_1', 'payment_intent.succeeded', '{}'::jsonb)
         on conflict (id) do nothing`);
await q(`insert into public.stripe_events (id, event_type, payload)
         values ('evt_dup_1', 'payment_intent.succeeded', '{}'::jsonb)
         on conflict (id) do nothing`);
const evtCount = (await one(
  `select count(*)::int as n from public.stripe_events where id = 'evt_dup_1'`)).n;
check('the same Stripe event delivered twice is stored once',
  evtCount === 1, `rows=${evtCount}`);

// --- forced ACH return (Unit 2, January) ---
const owner2 = await ownerId(unit2);
const pay2 = await insertPayment({ unit: unit2, owner: owner2, charge: janCharge2.id, pi: 'pi_test_002' });
await transition(pay2, 'processing');
await transition(pay2, 'succeeded');
check('payment 2 succeeded: Jan charge paid, unit owes Feb only',
  (await chargeStatus(janCharge2.id)) === 'paid' &&
    (await unitBalance(unit2)) === '250.00',
  `charge=${await chargeStatus(janCharge2.id)} unit2=${await unitBalance(unit2)}`);

const t2ret = await transition(pay2, 'returned', 'insufficient_funds',
  'The bank account did not have enough money.');
const pay2Entries = await paymentEntries(pay2);
const pay2Row = await one(
  `select status::text as s, failure_reason as fr from public.payments where id = $1`,
  [pay2]);
check('ACH return: originals reversed (2 reversals), charge re-opens, balance restored',
  t2ret.applied === true && t2ret.reversed_entries === 2 &&
    pay2Entries.length === 4 &&
    pay2Entries.filter((e) => e.is_reversal).length === 2 &&
    (await chargeStatus(janCharge2.id)) === 'open' &&
    (await unitBalance(unit2)) === '500.00' &&
    pay2Row.s === 'returned' &&
    pay2Row.fr === 'The bank account did not have enough money.',
  `t=${JSON.stringify(t2ret)} entries=${pay2Entries.length} charge=${await chargeStatus(janCharge2.id)} unit2=${await unitBalance(unit2)}`);

// --- failure before success posts nothing (Unit 3, January) ---
const owner3 = await ownerId(unit3);
const pay3 = await insertPayment({ unit: unit3, owner: owner3, charge: janCharge3.id, pi: 'pi_test_003' });
await transition(pay3, 'processing');
const t3 = await transition(pay3, 'failed', 'insufficient_funds',
  'The bank account did not have enough money.');
const pay3Entries = await paymentEntries(pay3);
check('failed payment posts nothing; charge stays open',
  t3.applied === true && pay3Entries.length === 0 &&
    (await chargeStatus(janCharge3.id)) === 'open' &&
    (await unitBalance(unit3)) === '500.00',
  `entries=${pay3Entries.length} unit3=${await unitBalance(unit3)}`);

// --- invalid transitions change nothing ---
const bad1 = await transition(pay3, 'succeeded');
const bad2 = await transition(pay1, 'processing');
const bad3 = await transition(pay2, 'refunded');
check('invalid transitions are refused verdicts (failed->succeeded, succeeded->processing, returned->refunded)',
  bad1.applied === false && bad1.reason === 'invalid_transition' &&
    bad2.applied === false && bad3.applied === false &&
    (await paymentEntries(pay3)).length === 0,
  `bad1=${JSON.stringify(bad1)}`);

// --- webhook event bookkeeping (Unit 4, January) ---
await asService();
await q(`insert into public.stripe_events (id, event_type, connect_account_id, payment_intent_id, payload)
         values ('evt_pay4', 'payment_intent.succeeded', 'acct_test_sunset', 'pi_test_004', '{}'::jsonb)`);
const owner4 = await ownerId(unit4);
const pay4 = await insertPayment({ unit: unit4, owner: owner4, charge: janCharge4.id, pi: 'pi_test_004' });
await transition(pay4, 'processing');
await transition(pay4, 'succeeded', null, null, 'evt_pay4');
const evt4 = await one(
  `select processing_status as ps, processed_at is not null as done
     from public.stripe_events where id = 'evt_pay4'`);
check('applying a transition marks its Stripe event processed',
  evt4.ps === 'processed' && evt4.done === true && (await chargeStatus(janCharge4.id)) === 'paid',
  JSON.stringify(evt4));

// ------------------------------------------------------------- late fees ----
// Unpaid Jan charges: every unit except 1 and 4 (30). Unpaid Feb: all 32.
// Flat $25 after a 10-day grace — both periods are far past due.
await asUser(A);
const fees1 = (await one(
  `select public.apply_late_fees($1) as r`, [SEED_ASSOC])).r;
check('late fees: 62 posted (30 Jan + 32 Feb), $1,550 total',
  fees1.fees_posted === 62 && fees1.total_fees === 1550,
  JSON.stringify(fees1));
const fees2 = (await one(
  `select public.apply_late_fees($1) as r`, [SEED_ASSOC])).r;
check('late fees never post twice for the same charge',
  fees2.fees_posted === 0 && fees2.total_fees === 0,
  JSON.stringify(fees2));

// ---------------------------------------------------------------- ageing --
const age2 = await one(
  `select total_balance::text as tb, total_outstanding::text as tos,
          days_over_90::text as over90, current_amount::text as cur
     from public.unit_ageing where unit_id = $1`, [unit2]);
const age1 = await one(
  `select total_balance::text as tb, days_over_90::text as over90
     from public.unit_ageing where unit_id = $1`, [unit1]);
check('ageing: returned unit shows $500 outstanding, all 90+ days, $550 with fees',
  age2.tos === '500.00' && age2.over90 === '500.00' && age2.tb === '550.00',
  JSON.stringify(age2));
check('ageing: paid-up unit shows only its February charge + fee ($275)',
  age1.over90 === '250.00' && age1.tb === '275.00',
  JSON.stringify(age1));

// --------------------------------------------------------- manual payment ---
await asUser(A);
await expectRefused('manual payment refuses ACH (Stripe-only methods)',
  /must go through Stripe/,
  () => q(`select public.record_manual_payment($1, $2, $3, 'ach', 250.00)`,
    [SEED_ASSOC, unit3, janCharge3.id]));
const manual = (await one(
  `select public.record_manual_payment($1, $2, $3, 'check', 250.00) as r`,
  [SEED_ASSOC, unit3, janCharge3.id])).r;
check('board-recorded check payment posts through the same ledger path',
  !!manual.payment_id && manual.posting.posted === true &&
    (await chargeStatus(janCharge3.id)) === 'paid' &&
    (await unitBalance(unit3)) === '300.00',
  `manual=${JSON.stringify(manual)} unit3=${await unitBalance(unit3)} (Jan fee 25 + Feb 250 + Feb fee 25)`);

// ---------------------------------------------------------- reconciliation --
const recon1 = (await one(
  `select public.run_reconciliation($1) as r`, [SEED_ASSOC])).r;
check('reconciliation matches: mirror $750 = ledger $750, difference 0',
  recon1.status === 'matched' && recon1.mirror_total === 750 &&
    recon1.ledger_total === 750 && recon1.difference === 0,
  JSON.stringify(recon1));

await asSuper();
await q(`insert into public.ledger_entries
  (association_id, fund_id, unit_id, entry_type, amount, memo, source_type, source_id)
  values ($1, $2, null, 'payment', -40.00, 'planted rogue entry', 'payment',
          '99999999-9999-4999-8999-999999999999')`,
  [SEED_ASSOC, SEED_OP_FUND]);
await asUser(A);
const recon2 = (await one(
  `select public.run_reconciliation($1) as r`, [SEED_ASSOC])).r;
check('reconciliation flags a planted $40 orphan entry as a mismatch',
  recon2.status === 'mismatch' && Math.abs(recon2.difference) === 40 &&
    recon2.orphan_entries.length === 1,
  JSON.stringify(recon2));

// ------------------------------------------------- create_owner_payment ---
await asUser(C);
await expectRefused('card payment refused while the board has cards off',
  /has not enabled card payments/,
  () => q(`select public.create_owner_payment($1, $2, $3, 'card', 257.55, 7.55)`,
    [SEED_ASSOC, unit1, janCharge1.id]));
await expectRefused('an ACH fee above Stripe\'s $5 cap is refused',
  /never exceed Stripe/,
  () => q(`select public.create_owner_payment($1, $2, null, 'ach', 256.00, 6.00)`,
    [SEED_ASSOC, unit1]));
const febCharge1 = await chargeFor(unit1, '2026-02');
const ownerPayment = (await one(
  `select public.create_owner_payment($1, $2, $3, 'ach', 252.02, 2.02) as id`,
  [SEED_ASSOC, unit1, febCharge1.id])).id;
const ownerPaymentRow = await one(
  `select status::text as s, fee_disclosed_at is not null as disclosed
     from public.payments where id = $1`, [ownerPayment]);
check('owner starts a payment: pending row with the fee disclosure stamped',
  ownerPaymentRow.s === 'pending' && ownerPaymentRow.disclosed === true,
  JSON.stringify(ownerPaymentRow));
await asUser(B);
await expectRefused('a stranger cannot start a payment for someone else\'s unit',
  /only the unit's owner or a board member/,
  () => q(`select public.create_owner_payment($1, $2, null, 'ach', 252.02, 2.02)`,
    [SEED_ASSOC, unit1]));

// ------------------------------------------------------------------- RLS --
await asUser(C);
const cPayments = (await one(
  'select count(*)::int as n from public.payments')).n;
check('owner-role user sees only their own unit\'s payments',
  cPayments >= 1, `visible payments=${cPayments}`);
const cSeedPayments = await q(
  `select unit_id from public.payments`);
check('every payment the owner can see belongs to their unit',
  cSeedPayments.every((r) => r.unit_id === unit1),
  `rows=${cSeedPayments.length}`);
await asUser(B);
const bSeedPayments = (await one(
  `select count(*)::int as n from public.payments where association_id = $1`,
  [SEED_ASSOC])).n;
check('another association\'s treasurer sees none of the seed payments',
  bSeedPayments === 0, `rows=${bSeedPayments}`);
await asUser(A);
const aEvents = (await one(
  'select count(*)::int as n from public.stripe_events')).n;
check('stripe_events is invisible to signed-in users (service_role only)',
  aEvents === 0, `rows=${aEvents}`);
await asAnon();
const anonPayments = await q('select count(*)::int as n from public.payments')
  .then((r) => r[0].n).catch(() => 0);
check('anon sees no payments', anonPayments === 0, `rows=${anonPayments}`);

await asUser(A);
const draft = (await one(
  `insert into public.reminder_drafts
     (association_id, unit_id, owner_id, kind, subject, body, created_by_user_id)
   values ($1, $2, $3, 'payment_reminder', 'A friendly reminder about your dues',
           'Draft body — a reminder only, never a legal letter.', $4)
   returning id`, [SEED_ASSOC, unit2, owner2, A]));
await asUser(C);
const cDrafts = (await one(
  'select count(*)::int as n from public.reminder_drafts')).n;
check('reminder drafts are board-only (owner sees none)',
  !!draft.id && cDrafts === 0, `owner-visible drafts=${cDrafts}`);

// --------------------------------------------------------------- autopay ---
await asUser(C);
await q(`insert into public.autopay_enrollments
  (association_id, unit_id, owner_id, stripe_customer_id, stripe_payment_method_id, method, status)
  values ($1, $2, $3, 'cus_fixture_1', 'pm_fixture_1', 'ach', 'active')`,
  [SEED_ASSOC, unit1, owner1]);
check('owner enrolls their own unit in autopay', true, 'enrollment inserted');
await asUser(A);
await expectRefused('a second ACTIVE autopay enrollment for the same unit is refused',
  /autopay_one_active_per_unit|duplicate key/,
  () => q(`insert into public.autopay_enrollments
    (association_id, unit_id, owner_id, stripe_customer_id, stripe_payment_method_id, method, status)
    values ($1, $2, $3, 'cus_fixture_2', 'pm_fixture_2', 'ach', 'active')`,
    [SEED_ASSOC, unit1, owner1]));
await asUser(B);
await expectRefused('another association\'s treasurer cannot enroll a seed unit',
  /row-level security/,
  () => q(`insert into public.autopay_enrollments
    (association_id, unit_id, owner_id, stripe_customer_id, stripe_payment_method_id, method, status)
    values ($1, $2, $3, 'cus_fixture_3', 'pm_fixture_3', 'ach', 'active')`,
    [SEED_ASSOC, unit2, owner2]));

// ------------------------------------------- assoc B: percent late fee -----
await asUser(B);
const assocB = (await one(
  `select public.create_association('B Palms Inc', 'B Palms', 'condo',
     '9 B Way', 'Tampa', 'FL', '33602', 1) as id`)).id;
const bUnitIds = [];
for (const label of ['B1', 'B2']) {
  const u = (await one(
    `insert into public.units (association_id, unit_label) values ($1, $2) returning id`,
    [assocB, label])).id;
  await q(`insert into public.owners (association_id, unit_id, display_name, email)
           values ($1, $2, $3, $4)`,
    [assocB, u, `Owner ${label}`, `${label.toLowerCase()}@example.com`]);
  bUnitIds.push(u);
}
await q(`insert into public.dues_schedules
  (association_id, name, amount_per_unit, cadence, operating_portion,
   reserve_portion, effective_from, late_fee_rule)
  values ($1, 'B monthly', 250.00, 'monthly', 190.00, 60.00, '2026-11-01',
          '{"grace_days": 10, "fee_type": "percent", "fee_percent": 10, "cap_amount": 20}'::jsonb)`,
  [assocB]);

// Periods relative to the run date keep this deterministic on any day:
// last month is always past a 10-day grace; next month is never due.
const nowD = new Date();
const lastMonth = new Date(nowD.getFullYear(), nowD.getMonth() - 1, 1);
const nextMonth = new Date(nowD.getFullYear(), nowD.getMonth() + 1, 1);
const fmtPeriod = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const lastPeriod = fmtPeriod(lastMonth);
const nextPeriod = fmtPeriod(nextMonth);

const genB1 = (await one(
  `select public.generate_charges($1, $2) as r`, [assocB, lastPeriod])).r;
const genB2 = (await one(
  `select public.generate_charges($1, $2) as r`, [assocB, nextPeriod])).r;
check('assoc B charges generated for last and next month (2 units each)',
  genB1.created === 2 && genB2.created === 2,
  `last=${JSON.stringify(genB1)} next=${JSON.stringify(genB2)}`);

const feesB = (await one(
  `select public.apply_late_fees($1) as r`, [assocB])).r;
check('percent late fee with cap: 10% of $250 = $25, capped at $20, x2 units = $40',
  feesB.fees_posted === 2 && feesB.total_fees === 40,
  JSON.stringify(feesB));
const feesB2 = (await one(
  `select public.apply_late_fees($1) as r`, [assocB])).r;
check('assoc B late-fee re-run posts nothing; next month is not yet due',
  feesB2.fees_posted === 0, JSON.stringify(feesB2));
check('assoc B unit balance: $250 (last) + $20 fee + $250 (next) = $520',
  (await unitBalance(bUnitIds[0])) === '520.00',
  `balance=${await unitBalance(bUnitIds[0])}`);

// ------------------------------------------- assoc B: refund reversal -----
const bCharge = await chargeFor(bUnitIds[0], lastPeriod);
const bOwner = await ownerId(bUnitIds[0]);
await asService();
const payB = (await one(
  `insert into public.payments
     (association_id, unit_id, owner_id, charge_id, method,
      stripe_payment_intent_id, stripe_connect_account_id, amount,
      processing_fee, fee_disclosed_at, status)
   values ($1, $2, $3, $4, 'ach', 'pi_test_b1', 'acct_test_b', 252.02, 2.02,
           now(), 'pending') returning id`,
  [assocB, bUnitIds[0], bOwner, bCharge.id])).id;
await transition(payB, 'succeeded');
const tRefund = await transition(payB, 'refunded');
check('refund of a succeeded payment reverses its entries and re-opens the charge',
  tRefund.applied === true && tRefund.reversed_entries === 2 &&
    (await chargeStatus(bCharge.id)) === 'open',
  `t=${JSON.stringify(tRefund)} charge=${await chargeStatus(bCharge.id)}`);

// ------------------------------------------------- assoc C: quarterly -----
await asUser(B);
const assocC = (await one(
  `select public.create_association('C Palms Inc', 'C Palms', 'condo',
     '7 C Way', 'Tampa', 'FL', '33602', 1) as id`)).id;
const cUnit = (await one(
  `insert into public.units (association_id, unit_label) values ($1, 'C1') returning id`,
  [assocC])).id;
await q(`insert into public.owners (association_id, unit_id, display_name, email)
         values ($1, $2, 'Owner C1', 'c1@example.com')`, [assocC, cUnit]);
await q(`insert into public.dues_schedules
  (association_id, name, amount_per_unit, cadence, operating_portion,
   reserve_portion, effective_from, late_fee_rule)
  values ($1, 'C quarterly', 900.00, 'quarterly', 600.00, 300.00, '2027-01-01', '{}'::jsonb)`,
  [assocC]);
const genQ = (await one(
  `select public.generate_charges($1, '2027-Q1') as r`, [assocC])).r;
const qCharge = await chargeFor(cUnit, '2027-Q1');
const genQ2 = (await one(
  `select public.generate_charges($1, '2027-Q1') as r`, [assocC])).r;
check('quarterly generation: one $900 charge split $600/$300, due 2027-01-01, idempotent',
  genQ.created === 1 && qCharge.amount === '900.00' &&
    qCharge.op === '600.00' && qCharge.res === '300.00' &&
    qCharge.due_date === '2027-01-01' && genQ2.created === 0,
  `gen=${JSON.stringify(genQ)} charge=${JSON.stringify(qCharge)}`);

// ------------------------------------- assoc C: partial + overpayment -----
// The $900 quarterly charge from the section above: pay $500, then the
// remaining $400, then $100 too much.
await asUser(B);
const partial1 = (await one(
  `select public.record_manual_payment($1, $2, $3, 'check', 500.00) as r`,
  [assocC, cUnit, qCharge.id])).r;
const partial1Entries = await q(
  `select amount::text as amount from public.ledger_entries
    where source_type = 'payment' and source_id = $1 order by amount desc`,
  [partial1.payment_id]);
check('partial payment: $500 against a $900 charge splits pro-rata ($333.33 op / $166.67 res)',
  partial1.posting.posted === true &&
    partial1Entries.length === 2 &&
    partial1Entries[0].amount === '-333.33' &&
    partial1Entries[1].amount === '-166.67' &&
    (await chargeStatus(qCharge.id)) === 'partially_paid',
  `entries=${JSON.stringify(partial1Entries)} status=${await chargeStatus(qCharge.id)}`);
const partial2 = (await one(
  `select public.record_manual_payment($1, $2, $3, 'check', 400.00) as r`,
  [assocC, cUnit, qCharge.id])).r;
check('paying the remainder completes the charge; unit balance is $0',
  partial2.posting.posted === true &&
    (await chargeStatus(qCharge.id)) === 'paid' &&
    (await unitBalance(cUnit)) === '0.00',
  `status=${await chargeStatus(qCharge.id)} balance=${await unitBalance(cUnit)}`);
const overpay = (await one(
  `select public.record_manual_payment($1, $2, null, 'check', 100.00) as r`,
  [assocC, cUnit])).r;
check('overpayment posts as unapplied credit to operating (unit balance -$100)',
  overpay.posting.unapplied === 100 &&
    (await unitBalance(cUnit)) === '-100.00',
  `posting=${JSON.stringify(overpay.posting)} balance=${await unitBalance(cUnit)}`);

// ------------------------------------- assoc D: the Dues headline ---------
// The Dues page headline ("$X still owed across N charges") is computed
// in the app as, per charge: amount + late fees − payments applied,
// counting only charges whose balance is above zero — where "applied"
// is the charge's succeeded allocations PLUS the unapplied remainder
// of any payment aimed at that charge (a dues+fee payment allocates
// only up to the dues; the fee part lands as the unit's credit, but it
// was paid against this charge). This is that exact formula in SQL,
// exercised against a two-unit association so the headline can be
// checked against the books themselves.
await asUser(B);
const assocD = (await one(
  `select public.create_association('D Palms Inc', 'D Palms', 'condo',
     '9 D Way', 'Tampa', 'FL', '33602', 1) as id`)).id;
const dUnitIds = [];
for (const label of ['D1', 'D2']) {
  const u = (await one(
    `insert into public.units (association_id, unit_label) values ($1, $2) returning id`,
    [assocD, label])).id;
  await q(`insert into public.owners (association_id, unit_id, display_name, email)
           values ($1, $2, $3, $4)`,
    [assocD, u, `Owner ${label}`, `${label.toLowerCase()}@example.com`]);
  dUnitIds.push(u);
}
await q(`insert into public.dues_schedules
  (association_id, name, amount_per_unit, cadence, operating_portion,
   reserve_portion, effective_from, late_fee_rule)
  values ($1, 'D monthly', 100.00, 'monthly', 80.00, 20.00, '2026-01-01',
          '{"grace_days": 10, "fee_type": "flat", "fee_amount": 25}'::jsonb)`,
  [assocD]);
await q(`select public.generate_charges($1, '2026-01')`, [assocD]);
await q(`select public.apply_late_fees($1)`, [assocD]);

const HEADLINE_SQL = `
  select coalesce(sum(bal), 0)::text as total, count(*)::int as n
  from (
    select c.amount
      + coalesce((select sum(le.amount) from public.ledger_entries le
                   where le.source_type = 'charge'
                     and le.entry_type = 'late_fee'
                     and le.source_id = c.id), 0)
      - coalesce((select sum(pa.amount) from public.payment_allocations pa
                   join public.payments p on p.id = pa.payment_id
                   where pa.charge_id = c.id and p.status = 'succeeded'), 0)
      - coalesce((select sum((p.amount - p.processing_fee) - coalesce(
                    (select sum(pa2.amount) from public.payment_allocations pa2
                      where pa2.payment_id = p.id), 0))
                  from public.payments p
                  where p.charge_id = c.id and p.status = 'succeeded'), 0)
      as bal
    from public.charges c
    where c.association_id = $1
  ) s
  where bal > 0`;
const headline = () => one(HEADLINE_SQL, [assocD]);
const dCharge1 = await chargeFor(dUnitIds[0], '2026-01');

const h0 = await headline();
check('dues headline: two $100 charges with $25 fees = $250.00 across 2 charges',
  h0.total === '250.00' && h0.n === 2, JSON.stringify(h0));

await asUser(B);
await q(`select public.record_manual_payment($1, $2, $3, 'check', 50.00)`,
  [assocD, dUnitIds[0], dCharge1.id]);
const h1 = await headline();
check('dues headline: a $50 partial payment drops it to $200.00, still 2 charges',
  h1.total === '200.00' && h1.n === 2, JSON.stringify(h1));

await q(`select public.record_manual_payment($1, $2, $3, 'check', 75.00)`,
  [assocD, dUnitIds[0], dCharge1.id]);
const h2 = await headline();
check('dues headline: paying dues + fee in full ($75 more) leaves $125.00 across 1 charge',
  h2.total === '125.00' && h2.n === 1, JSON.stringify(h2));
check('dues headline agrees with the books: the settled unit balance is $0',
  (await unitBalance(dUnitIds[0])) === '0.00',
  `unit balance=${await unitBalance(dUnitIds[0])}`);

// ------------------------------------- cash balances (migration 24) ------
// Board-facing fund figures are CASH (fund_cash_balances): money that
// actually arrived minus money that actually went out. A charge is a
// bill, not money; a late fee is a bigger bill, not money. Two fresh
// one-unit associations prove the rule end to end, against the accrual
// book view (fund_balances), which keeps the billed picture.
const cashOf = async (assocId, fundType) => (await one(
  `select balance::text as bal from public.fund_cash_balances
    where association_id = $1 and fund_type = $2 and parent_fund_id is null`,
  [assocId, fundType])).bal;
const bookOf = async (assocId, fundType) => (await one(
  `select balance::text as bal from public.fund_balances
    where association_id = $1 and fund_type = $2 and parent_fund_id is null`,
  [assocId, fundType])).bal;

await asUser(B);
const assocE = (await one(
  `select public.create_association('E Palms Inc', 'E Palms', 'condo',
     '5 E Way', 'Tampa', 'FL', '33602', 1) as id`)).id;
const eUnit = (await one(
  `insert into public.units (association_id, unit_label) values ($1, 'E1') returning id`,
  [assocE])).id;
await q(`insert into public.owners (association_id, unit_id, display_name, email)
         values ($1, $2, 'Owner E1', 'e1@example.com')`, [assocE, eUnit]);
await q(`insert into public.dues_schedules
  (association_id, name, amount_per_unit, cadence, operating_portion,
   reserve_portion, effective_from, late_fee_rule)
  values ($1, 'E monthly', 100.00, 'monthly', 100.00, 0.00, '2026-01-01',
          '{}'::jsonb)`,
  [assocE]);
const eOpFund = (await one(
  `select id from public.funds
    where association_id = $1 and fund_type = 'operating'
      and parent_fund_id is null`, [assocE])).id;
await q(`select public.generate_charges($1, '2026-01')`, [assocE]);
const eCharge = await chargeFor(eUnit, '2026-01');
check('cash: a $100 charge moves no cash (cash $0; the book view shows the $100 billed)',
  (await cashOf(assocE, 'operating')) === '0.00' &&
    (await bookOf(assocE, 'operating')) === '100.00',
  `cash=${await cashOf(assocE, 'operating')} book=${await bookOf(assocE, 'operating')}`);

await asUser(B);
await q(`select public.record_manual_payment($1, $2, $3, 'check', 100.00)`,
  [assocE, eUnit, eCharge.id]);
check('cash: paying the $100 puts $100 in the bank (cash $100)',
  (await cashOf(assocE, 'operating')) === '100.00',
  `cash=${await cashOf(assocE, 'operating')}`);

await q(`select public.record_expense($1, $2, 40.00, 'repairs', 'Vendor')`,
  [assocE, eOpFund]);
check('cash: spending $40 leaves $60 cash (book balance is -$40: billed $100, paid $100, spent $40)',
  (await cashOf(assocE, 'operating')) === '60.00' &&
    (await bookOf(assocE, 'operating')) === '-40.00',
  `cash=${await cashOf(assocE, 'operating')} book=${await bookOf(assocE, 'operating')}`);

await asUser(B);
const assocF = (await one(
  `select public.create_association('F Palms Inc', 'F Palms', 'condo',
     '3 F Way', 'Tampa', 'FL', '33602', 1) as id`)).id;
const fUnit = (await one(
  `insert into public.units (association_id, unit_label) values ($1, 'F1') returning id`,
  [assocF])).id;
await q(`insert into public.owners (association_id, unit_id, display_name, email)
         values ($1, $2, 'Owner F1', 'f1@example.com')`, [assocF, fUnit]);
await q(`insert into public.dues_schedules
  (association_id, name, amount_per_unit, cadence, operating_portion,
   reserve_portion, effective_from, late_fee_rule)
  values ($1, 'F monthly', 100.00, 'monthly', 100.00, 0.00, '2026-01-01',
          '{"grace_days": 10, "fee_type": "flat", "fee_amount": 25}'::jsonb)`,
  [assocF]);
await q(`select public.generate_charges($1, $2)`, [assocF, lastPeriod]);
const fCharge = await chargeFor(fUnit, lastPeriod);
const fPay = (await one(
  `select public.record_manual_payment($1, $2, $3, 'check', 100.00) as r`,
  [assocF, fUnit, fCharge.id])).r;
check('cash: the second association also reaches $100 cash once paid',
  (await cashOf(assocF, 'operating')) === '100.00',
  `cash=${await cashOf(assocF, 'operating')}`);

const fReversed = await transition(fPay.payment_id, 'returned');
check('cash: reversing the payment takes the cash back out (cash $0, charge owed again)',
  fReversed.applied === true &&
    (await cashOf(assocF, 'operating')) === '0.00' &&
    (await chargeStatus(fCharge.id)) === 'open',
  `cash=${await cashOf(assocF, 'operating')} charge=${await chargeStatus(fCharge.id)}`);

await asUser(B);
const fFees = (await one(
  `select public.apply_late_fees($1) as r`, [assocF])).r;
check('cash: a $25 late fee posts but moves no cash (cash still $0; the unit owes $125)',
  fFees.fees_posted === 1 &&
    (await cashOf(assocF, 'operating')) === '0.00' &&
    (await unitBalance(fUnit)) === '125.00',
  `fees=${JSON.stringify(fFees)} cash=${await cashOf(assocF, 'operating')} owed=${await unitBalance(fUnit)}`);

// ---------------------------------------------------------------- done ----
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed` +
  (failed.length ? ` — FAILED: ${failed.map((f) => f.name).join('; ')}` : ''));
await db.close();
process.exit(failed.length ? 1 : 0);
