// DuesLedger Phase 3 database-rule proof — runs the REAL migrations
// (../../supabase/migrations, unmodified) + seed.sql against an embedded
// WASM Postgres (PGlite), then exercises the Phase 3 machinery:
//   * the reserve tracker: seeded study + components, percent-funded
//     math checked against hand-computed fixtures;
//   * fund transfers: the reserve total only moves when money truly
//     leaves the reserve side; out-of-reserve transfers are flagged;
//   * the balance cache + verification: a deliberately corrupted cache
//     row is detected and reported (BUILD_ORDER Phase 3 exit check);
//   * bank reconciliation: statement import, deterministic auto-match,
//     a forced mismatch (unexplained bank lines), and its resolution;
//   * the treasurer packet: contents verified against the sample
//     association's ledger (Sunset Palms: operating $12,840 / reserve
//     $38,250 at seed), and the snapshot proven frozen;
//   * documents visibility and RLS on every new table.
// No Supabase project, no Stripe account, no network, $0.
//
// Run:  npm install && npm run test:phase3     (from this directory)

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
const SEED_STUDY = 'a0000000-0000-4000-8000-000000000001';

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
const phase3MigrationFiles = [
  '20261218000010_reserves_bank.sql',
  '20261218000011_phase3_functions.sql',
  '20261218000012_phase3_rls.sql',
];
check('all 3 Phase 3 migrations present (29 total with Phases 4–5, Stage 2, Questions, Invites + Invite www)',
  migrationFiles.length === 29 &&
    phase3MigrationFiles.every((f) => migrationFiles.includes(f)),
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
async function fundBalance(fundId) {
  return (await one(
    'select balance::text as b from public.fund_balances where fund_id = $1',
    [fundId])).b;
}

const unit1 = await unitId('Unit 1');
const owner1 = await ownerId(unit1);

await asSuper();
await q(`update public.owners set portal_user_id = $1 where id = $2`, [C, owner1]);
await q(`insert into public.memberships (association_id, user_id, role, portal_login_status)
         values ($1, $2, 'owner', 'active')`, [SEED_ASSOC, C]);
await q(`update public.associations
         set stripe_connect_account_id = 'acct_test_sunset'
         where id = $1`, [SEED_ASSOC]);

// B's own association (for cross-association refusals).
await asUser(B);
const assocB = (await one(
  `select public.create_association('B Palms Inc', 'B Palms', 'condo',
     '9 B Way', 'Tampa', 'FL', '33602', 1) as id`)).id;
await asSuper();
const bOpFund = (await one(
  `select id from public.funds
    where association_id = $1 and fund_type = 'operating'`, [assocB])).id;

// ------------------------------------------------- reserve tracker ------
await asUser(A);
const status0 = await one(
  `select reserve_balance::text as bal, required_total::text as req,
          percent_funded::text as pct, shortfall::text as short,
          underfunded, component_count
     from public.association_reserve_status where association_id = $1`,
  [SEED_ASSOC]);
check('seed reserve status: $38,250 held of $61,700 required = 61.99% funded',
  status0.bal === '38250.00' && status0.req === '61700.00' &&
    status0.pct === '61.99' && status0.short === '23450.00' &&
    status0.underfunded === true && status0.component_count === 3,
  JSON.stringify(status0));

const funding = await one(
  `select component_count, required_total::text as req
     from public.reserve_study_funding where study_id = $1`, [SEED_STUDY]);
check('study funding view: 3 components, $61,700 required total',
  funding.component_count === 3 && funding.req === '61700.00',
  JSON.stringify(funding));

// Pristine packet on the untouched seed — the BUILD_ORDER fixture:
// operating $12,840 / reserve $38,250, 32-unit roster, 61.99% funded.
const pkt0 = (await one(
  `select public.generate_treasurer_packet($1, 'handover_packet') as r`,
  [SEED_ASSOC])).r;
const snap0 = (await one(
  'select snapshot from public.treasurer_packets where id = $1',
  [pkt0.packet_id])).snapshot;
check('pristine packet: operating $12,840 / reserve $38,250 straight from the ledger',
  pkt0.operating === 12840 && pkt0.reserve === 38250 &&
    snap0.fund_totals.all === 51090 &&
    snap0.ledger_summary.all_time.opening_balance === 51090,
  `packet=${JSON.stringify(pkt0)}`);
check('pristine packet: 32-unit roster, 61.99% funded, nobody delinquent',
  snap0.roster.length === 32 && Number(snap0.reserve.percent_funded) === 61.99 &&
    snap0.delinquency.total_outstanding === 0 &&
    snap0.delinquency.units.length === 0 &&
    snap0.reserve.components.length === 3,
  `roster=${snap0.roster.length} pct=${snap0.reserve.percent_funded}`);

// ------------------------------------------- fund transfers ---------------
// A component sub-fund under the reserve root (board table write).
const roofFund = (await one(
  `insert into public.funds
     (association_id, fund_type, name, parent_fund_id)
   values ($1, 'reserve', 'Reserve — Roof', $2) returning id`,
  [SEED_ASSOC, SEED_RES_FUND])).id;

const t1 = (await one(
  `select public.post_fund_transfer($1, $2, $3, 5000.00, 'Roof sinking fund') as r`,
  [SEED_ASSOC, SEED_RES_FUND, roofFund])).r;
check('transfer $5,000 reserve root -> roof sub-fund: balances move, reserve total does not',
  t1.out_of_reserve === false && t1.from_balance === 33250 &&
    t1.to_balance === 5000 &&
    (await fundBalance(SEED_RES_FUND)) === '33250.00' &&
    (await fundBalance(roofFund)) === '5000.00',
  JSON.stringify(t1));
const status1 = await one(
  `select percent_funded::text as pct from public.association_reserve_status
    where association_id = $1`, [SEED_ASSOC]);
check('percent-funded unchanged by an intra-reserve transfer (still 61.99)',
  status1.pct === '61.99', JSON.stringify(status1));

const t2 = (await one(
  `select public.post_fund_transfer($1, $2, $3, 1000.00, 'Board vote 2026-01-12: cover elevator repair') as r`,
  [SEED_ASSOC, roofFund, SEED_OP_FUND])).r;
check('transfer $1,000 roof -> operating is flagged out_of_reserve',
  t2.out_of_reserve === true &&
    (await fundBalance(SEED_OP_FUND)) === '13840.00' &&
    (await fundBalance(roofFund)) === '4000.00',
  JSON.stringify(t2));
const status2 = await one(
  `select reserve_balance::text as bal, percent_funded::text as pct,
          shortfall::text as short
     from public.association_reserve_status where association_id = $1`,
  [SEED_ASSOC]);
check('reserve picture after money left: $37,250 held = 60.37% funded, $24,450 short',
  status2.bal === '37250.00' && status2.pct === '60.37' &&
    status2.short === '24450.00',
  JSON.stringify(status2));

await asUser(B);
await expectRefused('another association\'s treasurer cannot transfer seed funds',
  /only a board member/,
  () => q(`select public.post_fund_transfer($1, $2, $3, 10.00)`,
    [SEED_ASSOC, SEED_RES_FUND, roofFund]));
await asUser(A);
await expectRefused('a transfer cannot exceed what the fund holds',
  /cannot move money the fund does not have/,
  () => q(`select public.post_fund_transfer($1, $2, $3, 999999.00)`,
    [SEED_ASSOC, SEED_OP_FUND, SEED_RES_FUND]));
await expectRefused('a transfer cannot pull in another association\'s fund',
  /must belong to this association/,
  () => q(`select public.post_fund_transfer($1, $2, $3, 10.00)`,
    [SEED_ASSOC, SEED_OP_FUND, bOpFund]));
await expectRefused('a transfer to the same fund is refused',
  /two different funds/,
  () => q(`select public.post_fund_transfer($1, $2, $2, 10.00)`,
    [SEED_ASSOC, SEED_OP_FUND]));
await expectRefused('a zero transfer is refused',
  /must be positive/,
  () => q(`select public.post_fund_transfer($1, $2, $3, 0)`,
    [SEED_ASSOC, SEED_OP_FUND, SEED_RES_FUND]));

await asSuper();
const transferAudit = await one(
  `select
     (select count(*)::int from public.fund_transfers
       where association_id = $1) as transfers,
     (select count(*)::int from public.ledger_entries
       where association_id = $1 and entry_type = 'transfer') as entries,
     (select coalesce(sum(amount), 0)::text from public.ledger_entries
       where association_id = $1 and entry_type = 'transfer') as net,
     (select count(*)::int from public.audit_log
       where association_id = $1 and action = 'fund_transfer') as audits`,
  [SEED_ASSOC]);
check('transfers ledgered as balanced pairs (net $0) and written to the audit log',
  transferAudit.transfers === 2 && transferAudit.entries === 4 &&
    transferAudit.net === '0.00' && transferAudit.audits === 2,
  JSON.stringify(transferAudit));
await expectRefused('the audit log cannot be rewritten (append-only)',
  /append-only/,
  () => q(`update public.audit_log set action = 'forged'
            where association_id = $1`, [SEED_ASSOC]));

// --------------------------------- balance cache + verification -----------
await asUser(A);
const refresh1 = (await one(
  'select public.refresh_fund_balance_cache($1) as r', [SEED_ASSOC])).r;
check('cache refresh covers all 3 funds',
  refresh1.funds_refreshed === 3, JSON.stringify(refresh1));
const ver1 = (await one(
  'select public.run_balance_verification($1) as r', [SEED_ASSOC])).r;
check('verification: cache agrees with the ledger on every fund',
  ver1.status === 'matched' && ver1.funds_checked === 3 &&
    ver1.funds_mismatched === 0,
  JSON.stringify({ status: ver1.status, checked: ver1.funds_checked }));
const roofDetail = ver1.funds.find((f) => f.fund_id === roofFund);
check('verification recomputes the roof fund by entry type (transfer net $4,000)',
  roofDetail && roofDetail.ledger_total === 4000 &&
    roofDetail.by_type.transfer === 4000 && roofDetail.difference === 0,
  JSON.stringify(roofDetail));

// BUILD_ORDER Phase 3 exit check: deliberately corrupted cached
// balances are detected and reported.
await asSuper();
await q(`update public.fund_balance_cache
          set cached_balance = 9999.00 where fund_id = $1`, [roofFund]);
await asUser(A);
const ver2 = (await one(
  'select public.run_balance_verification($1) as r', [SEED_ASSOC])).r;
const roofBad = ver2.funds.find((f) => f.fund_id === roofFund);
check('a corrupted cache row is caught: run flags mismatch, names the fund and both numbers',
  ver2.status === 'mismatch' && ver2.funds_mismatched === 1 &&
    roofBad.problem === 'cache_differs_from_ledger' &&
    roofBad.ledger_total === 4000 && roofBad.cached_balance === 9999 &&
    roofBad.difference === 5999,
  JSON.stringify(roofBad));
await q('select public.refresh_fund_balance_cache($1)', [SEED_ASSOC]);
const ver3 = (await one(
  'select public.run_balance_verification($1) as r', [SEED_ASSOC])).r;
check('after a refresh the verification is clean again (the ledger never moved)',
  ver3.status === 'matched' &&
    (await fundBalance(roofFund)) === '4000.00',
  JSON.stringify({ status: ver3.status }));

// --------------------------------- bank reconciliation --------------------
// January activity: charges for all 32 units; Unit 1 pays by ACH;
// two expenses leave the operating fund.
const gen = (await one(
  `select public.generate_charges($1, '2026-01') as r`, [SEED_ASSOC])).r;
check('January charges generated (32 x $250)',
  gen.created === 32 && gen.total_amount === 8000, JSON.stringify(gen));
const janCharge1 = (await one(
  `select id from public.charges where unit_id = $1 and period = '2026-01'`,
  [unit1])).id;

await asService();
const pay1 = (await one(
  `insert into public.payments
     (association_id, unit_id, owner_id, charge_id, method,
      stripe_payment_intent_id, stripe_connect_account_id, amount,
      processing_fee, fee_disclosed_at, status)
   values ($1, $2, $3, $4, 'ach', 'pi_phase3_001', 'acct_test_sunset',
           252.02, 2.02, now(), 'pending') returning id`,
  [SEED_ASSOC, unit1, owner1, janCharge1])).id;
await q(`select public.apply_payment_transition($1, 'processing', null, null, null)`, [pay1]);
await q(`select public.apply_payment_transition($1, 'succeeded', null, null, null)`, [pay1]);

await asUser(A);
const expense1 = (await one(
  `insert into public.ledger_entries
     (association_id, fund_id, entry_type, amount, memo, source_type,
      created_by_user_id)
   values ($1, $2, 'expense', -450.00, 'Landscaping — January (SAMPLE)',
           'manual', $3) returning id`,
  [SEED_ASSOC, SEED_OP_FUND, A])).id;

const today = new Date().toISOString().slice(0, 10);
const imp = (await one(
  `select public.import_bank_lines($1, 'january-statement.csv', $2::jsonb) as r`,
  [SEED_ASSOC, JSON.stringify([
    { posted_date: today, description: 'STRIPE PAYOUT 8842', amount: 250.00 },
    { posted_date: today, description: 'GREENLAWN SERVICES', amount: -450.00 },
    { posted_date: today, description: 'UNKNOWN VENDOR', amount: -89.99 },
    { posted_date: today, description: 'BANK SERVICE FEE', amount: -12.00 },
  ])])).r;
check('statement import: 4 lines, $250.00 in / -$551.99 out',
  imp.lines_imported === 4 && imp.total_in === 250 &&
    imp.total_out === -551.99,
  JSON.stringify(imp));

const auto = (await one(
  'select public.auto_match_bank_lines($1) as r', [SEED_ASSOC])).r;
check('auto-match pairs the payout and the landscaper, leaves the two unknowns',
  auto.matched === 2 && auto.ambiguous_left_unmatched === 0,
  JSON.stringify(auto));

const run1 = (await one(
  'select public.run_bank_reconciliation($1) as r', [SEED_ASSOC])).r;
check('reconciliation flags the mismatch: 2 unexplained bank lines named',
  run1.status === 'mismatch' && run1.lines_unmatched === 2 &&
    run1.unmatched_lines.length === 2 &&
    run1.unclaimed_ledger_items.length === 0,
  JSON.stringify({ status: run1.status, unmatched: run1.lines_unmatched }));

const lineByDesc = async (desc) => (await one(
  `select id, status::text as status from public.bank_statement_lines
    where association_id = $1 and description = $2`, [SEED_ASSOC, desc]));
const l3 = await lineByDesc('UNKNOWN VENDOR');
const l4 = await lineByDesc('BANK SERVICE FEE');

await q(`select public.ignore_bank_line($1, 'Monthly bank service fee — expected')`,
  [l4.id]);
const expense2 = (await one(
  `insert into public.ledger_entries
     (association_id, fund_id, entry_type, amount, memo, source_type,
      created_by_user_id)
   values ($1, $2, 'expense', -89.99, 'Pool pump repair (SAMPLE)',
           'manual', $3) returning id`,
  [SEED_ASSOC, SEED_OP_FUND, A])).id;
await q(`select public.match_bank_line($1, null, $2)`, [l3.id, expense2]);

const run2 = (await one(
  'select public.run_bank_reconciliation($1) as r', [SEED_ASSOC])).r;
check('after the board explains both lines, reconciliation is clean',
  run2.status === 'matched' && run2.lines_matched === 3 &&
    run2.lines_ignored === 1 && run2.lines_unmatched === 0,
  JSON.stringify({ status: run2.status, matched: run2.lines_matched }));

await expectRefused('a matched line cannot be matched again',
  /only an unmatched line/,
  () => q(`select public.match_bank_line($1, null, $2)`, [l3.id, expense1]));
await asUser(B);
await expectRefused('another association\'s treasurer cannot touch seed bank lines',
  /only a board member/,
  () => q(`select public.unmatch_bank_line($1)`, [l3.id]));
await asUser(C);
const cLines = await q(
  'select id from public.bank_statement_lines where association_id = $1',
  [SEED_ASSOC]);
check('an owner sees no bank lines (bookkeeper-only table)', cLines.length === 0,
  `rows=${cLines.length}`);
await asAnon();
await expectRefused('anonymous reads of bank lines are refused outright',
  /permission denied/,
  () => q('select id from public.bank_statement_lines'));

// ------------------------------- the rich packet --------------------------
// Hand-computed expectations after everything above:
//   operating = 12,840 + 1,000 (transfer in) + 6,080 (Jan charges)
//               - 190 (Unit 1 payment) - 450 - 89.99 (expenses)
//             = 19,190.01
//   reserve   = root 35,110 + roof 4,000 = 39,110
//   funded    = 39,110 / 61,700 = 63.39%; shortfall 22,590
//   delinquent = 31 units x $250 = $7,750
await asUser(A);
const pkt1 = (await one(
  `select public.generate_treasurer_packet($1, 'handover_packet') as r`,
  [SEED_ASSOC])).r;
const snap1 = (await one(
  'select snapshot from public.treasurer_packets where id = $1',
  [pkt1.packet_id])).snapshot;
check('packet fund totals match the hand-computed ledger (operating 19190.01, reserve 39110)',
  Math.abs(snap1.fund_totals.operating - 19190.01) < 0.001 &&
    snap1.fund_totals.reserve === 39110 &&
    Math.abs(snap1.fund_totals.all - 58300.01) < 0.001,
  `operating=${snap1.fund_totals.operating} reserve=${snap1.fund_totals.reserve}`);
check('packet reserve picture: 63.39% funded, $22,590 short, flagged underfunded',
  Number(snap1.reserve.percent_funded) === 63.39 &&
    snap1.reserve.shortfall === 22590 && snap1.reserve.underfunded === true,
  `pct=${snap1.reserve.percent_funded} shortfall=${snap1.reserve.shortfall}`);
check('packet delinquency: 31 units, $7,750 outstanding (Unit 1 paid)',
  snap1.delinquency.units.length === 31 &&
    snap1.delinquency.total_outstanding === 7750,
  `units=${snap1.delinquency.units.length} total=${snap1.delinquency.total_outstanding}`);
check('packet budget vs actual: $8,000 billed, $250 collected (3.13%)',
  snap1.budget_vs_actual.billed === 8000 &&
    snap1.budget_vs_actual.collected === 250 &&
    Math.abs(snap1.budget_vs_actual.collection_rate - 3.13) < 0.001,
  JSON.stringify(snap1.budget_vs_actual));
check('packet flags exactly the one transfer out of reserve ($1,000)',
  snap1.transfers_out_of_reserve.length === 1 &&
    snap1.transfers_out_of_reserve[0].amount === 1000,
  JSON.stringify(snap1.transfers_out_of_reserve));
check('packet bank section: latest run matched, no unmatched lines left',
  snap1.bank.latest_bank_run.status === 'matched' &&
    snap1.bank.unmatched_lines.length === 0,
  JSON.stringify(snap1.bank.latest_bank_run));
check('handover extras: board roster, Stripe state, checklist present',
  Array.isArray(snap1.handover.board) &&
    snap1.handover.board.some((m) => m.role === 'treasurer') &&
    snap1.handover.stripe.connected === true &&
    snap1.handover.checklist.length >= 5,
  `board=${JSON.stringify(snap1.handover.board)}`);

// The snapshot is frozen: later activity must not rewrite history.
await q(`select public.post_fund_transfer($1, $2, $3, 100.00, 'post-packet move')`,
  [SEED_ASSOC, roofFund, SEED_OP_FUND]);
const snap1Again = (await one(
  'select snapshot from public.treasurer_packets where id = $1',
  [pkt1.packet_id])).snapshot;
check('the packet is a frozen snapshot (later transfers do not rewrite it)',
  Math.abs(snap1Again.fund_totals.operating - 19190.01) < 0.001,
  `operating still ${snap1Again.fund_totals.operating}`);

await asUser(C);
const cPackets = await q(
  'select id from public.treasurer_packets where association_id = $1',
  [SEED_ASSOC]);
check('an owner cannot read treasurer packets', cPackets.length === 0,
  `rows=${cPackets.length}`);
await expectRefused('an owner cannot generate a packet',
  /only a board member or bookkeeper/,
  () => q(`select public.generate_treasurer_packet($1, 'treasurer_packet')`,
    [SEED_ASSOC]));

// ------------------------------- documents --------------------------------
await asUser(A);
await q(`insert into public.documents
   (association_id, category, title, visibility, uploaded_by_user_id)
   values ($1, 'budget', '2026 Budget (SAMPLE)', 'owners', $2)`,
  [SEED_ASSOC, A]);
const aDocs = await q(
  'select title from public.documents where association_id = $1', [SEED_ASSOC]);
check('the treasurer sees both documents (board-only study + owners budget)',
  aDocs.length === 2, `rows=${aDocs.length}`);
await asUser(C);
const cDocs = await q(
  'select title, visibility::text as v from public.documents where association_id = $1',
  [SEED_ASSOC]);
check('an owner sees only owners-visible documents',
  cDocs.length === 1 && cDocs[0].v === 'owners',
  JSON.stringify(cDocs));
await expectRefused('an owner cannot add documents',
  /row-level security/,
  () => q(`insert into public.documents (association_id, category, title)
           values ($1, 'other', 'Sneaky')`, [SEED_ASSOC]));

// ------------------------- reserve data integrity -------------------------
await asUser(A);
await expectRefused('a component cannot point at the operating fund',
  /must be a reserve fund of the same association/,
  () => q(`insert into public.reserve_components
     (study_id, association_id, fund_id, name, replacement_cost, required_balance)
     values ($1, $2, $3, 'Fake component', 1000, 100)`,
    [SEED_STUDY, SEED_ASSOC, SEED_OP_FUND]));
await expectRefused('a component cannot borrow another association\'s study',
  /association must match its study/,
  () => q(`insert into public.reserve_components
     (study_id, association_id, name, replacement_cost, required_balance)
     values ($1, $2, 'Fake component', 1000, 100)`,
    [SEED_STUDY, assocB]));
await asUser(C);
await expectRefused('an owner cannot create a reserve study',
  /row-level security/,
  () => q(`insert into public.reserve_studies
     (association_id, study_type, study_date)
     values ($1, 'traditional', '2026-01-01')`, [SEED_ASSOC]));

// --------------------------- bank batch matching (migration 25) -----------
// February: five more owners pay their $250 dues. The bank bundles
// three of the checks into ONE $750 deposit line — the case the old
// one-line-one-payment model could never explain.
await asUser(A);
const genFeb = (await one(
  `select public.generate_charges($1, '2026-02') as r`, [SEED_ASSOC])).r;
check('February charges generated (32 x $250)',
  genFeb.created === 32, JSON.stringify(genFeb));

async function febPayment(unitLabel, piRef) {
  const u = await unitId(unitLabel);
  const o = await ownerId(u);
  const ch = (await one(
    `select id from public.charges where unit_id = $1 and period = '2026-02'`,
    [u])).id;
  await asService();
  const pid = (await one(
    `insert into public.payments
       (association_id, unit_id, owner_id, charge_id, method,
        stripe_payment_intent_id, stripe_connect_account_id, amount,
        processing_fee, fee_disclosed_at, status)
     values ($1, $2, $3, $4, 'ach', $5, 'acct_test_sunset',
             250.00, 0, now(), 'pending') returning id`,
    [SEED_ASSOC, u, o, ch, piRef])).id;
  await q(`select public.apply_payment_transition($1, 'processing', null, null, null)`, [pid]);
  await q(`select public.apply_payment_transition($1, 'succeeded', null, null, null)`, [pid]);
  await asUser(A);
  return pid;
}
const bp1 = await febPayment('Unit 2', 'pi_phase3_batch1');
const bp2 = await febPayment('Unit 3', 'pi_phase3_batch2');
const bp3 = await febPayment('Unit 4', 'pi_phase3_batch3');
const bp4 = await febPayment('Unit 5', 'pi_phase3_batch4');
const bp5 = await febPayment('Unit 6', 'pi_phase3_batch5');

const impFeb = (await one(
  `select public.import_bank_lines($1, 'february-statement.csv', $2::jsonb) as r`,
  [SEED_ASSOC, JSON.stringify([
    { posted_date: today, description: 'BUNDLED CHECK DEPOSIT', amount: 750.00 },
    { posted_date: today, description: 'SECOND DEPOSIT', amount: 500.00 },
  ])])).r;
check('February statement import: the bundled $750 line and a $500 line',
  impFeb.lines_imported === 2, JSON.stringify(impFeb));
const bundleLine = (await one(
  `select id from public.bank_statement_lines
    where association_id = $1 and description = 'BUNDLED CHECK DEPOSIT'`,
  [SEED_ASSOC])).id;
const secondLine = (await one(
  `select id from public.bank_statement_lines
    where association_id = $1 and description = 'SECOND DEPOSIT'`,
  [SEED_ASSOC])).id;
const lineState = async (lineId) => (await one(
  `select match_state, matched_amount::text as matched
     from public.bank_statement_line_states where line_id = $1`, [lineId]));

const addBundle = (await one(
  `select public.add_bank_line_matches($1, $2::uuid[], $3::uuid[]) as r`,
  [bundleLine, [bp1, bp2, bp3], []])).r;
const bundleState = await lineState(bundleLine);
check('one line matched to 3 payments summing exactly reads as matched',
  addBundle.added === 3 && addBundle.state === 'matched' &&
    bundleState.match_state === 'matched' && bundleState.matched === '750.00',
  `rpc=${JSON.stringify(addBundle)} view=${JSON.stringify(bundleState)}`);

const addPartial = (await one(
  `select public.add_bank_line_matches($1, $2::uuid[], $3::uuid[]) as r`,
  [secondLine, [bp4], []])).r;
const partialState = await lineState(secondLine);
check('a partial sum reads as partly matched ($250 of $500)',
  addPartial.state === 'partly_matched' &&
    partialState.match_state === 'partly_matched' &&
    partialState.matched === '250.00',
  `rpc=${JSON.stringify(addPartial)} view=${JSON.stringify(partialState)}`);

await expectRefused('the same payment cannot be matched to two lines',
  /already matched/,
  () => q(`select public.add_bank_line_matches($1, $2::uuid[], $3::uuid[])`,
    [secondLine, [bp1], []]));

const bundleMatchIds = await q(
  `select id from public.bank_statement_line_matches
    where statement_line_id = $1 and payment_id = $2`, [bundleLine, bp2]);
await q('select public.remove_bank_line_match($1)', [bundleMatchIds[0].id]);
const afterRemove = await lineState(bundleLine);
check('removing one match drops the line back to partly matched ($500 of $750)',
  afterRemove.match_state === 'partly_matched' && afterRemove.matched === '500.00',
  JSON.stringify(afterRemove));
await q(`select public.add_bank_line_matches($1, $2::uuid[], $3::uuid[])`,
  [bundleLine, [bp2], []]);
const restored = await lineState(bundleLine);
check('re-adding the removed match restores the full match',
  restored.match_state === 'matched' && restored.matched === '750.00',
  JSON.stringify(restored));

// Backfill: plant a match the OLD way (ids stored on the line, the
// pre-25 shape) and prove the migration's converter turns it into a
// match row — and that running it again converts nothing twice.
await asService();
const legacyLine = (await one(
  `insert into public.bank_statement_lines
     (association_id, posted_date, description, amount, status,
      match_method, matched_payment_id, matched_at)
   values ($1, $2, 'LEGACY PAYOUT', 250.00, 'matched', 'manual', $3, now())
   returning id`, [SEED_ASSOC, today, bp5])).id;
const converted1 = (await one('select public.backfill_bank_line_matches() as n')).n;
const converted2 = (await one('select public.backfill_bank_line_matches() as n')).n;
await asUser(A);
const legacyState = await lineState(legacyLine);
const legacyRows = (await one(
  `select count(*)::int as n from public.bank_statement_line_matches
    where statement_line_id = $1 and payment_id = $2`, [legacyLine, bp5])).n;
check('backfill converts a pre-existing 1:1 match and is idempotent',
  converted1 === 1 && converted2 === 0 && legacyRows === 1 &&
    legacyState.match_state === 'matched',
  `first=${converted1} second=${converted2} rows=${legacyRows} state=${JSON.stringify(legacyState)}`);
// The planted legacy columns are history now; clear them the way the
// migration itself did so nothing downstream trips on the old shape.
await asService();
await q(`update public.bank_statement_lines
         set status = 'unmatched', match_method = null,
             matched_payment_id = null, matched_ledger_entry_id = null,
             matched_at = null
         where id = $1`, [legacyLine]);
await asUser(A);

// The whole picture through a reconciliation run: January's 3 matched
// + 1 set aside, the bundle and the legacy line matched, the second
// deposit still partly explained — and every February payment claimed.
const run3 = (await one(
  'select public.run_bank_reconciliation($1) as r', [SEED_ASSOC])).r;
check('reconciliation counts derived states (5 matched, 1 set aside, 1 partly = unexplained)',
  run3.status === 'mismatch' && run3.lines_matched === 5 &&
    run3.lines_ignored === 1 && run3.lines_unmatched === 1 &&
    run3.unmatched_lines.length === 1 &&
    Number(run3.unmatched_lines[0].matched_amount) === 250 &&
    run3.unclaimed_ledger_items.length === 0,
  JSON.stringify({ status: run3.status, matched: run3.lines_matched,
    unmatched: run3.lines_unmatched,
    first: run3.unmatched_lines[0] ?? null,
    unclaimed: run3.unclaimed_ledger_items.length }));

await asUser(C);
const cStates = await q(
  'select line_id from public.bank_statement_line_states where association_id = $1',
  [SEED_ASSOC]);
const cMatches = await q(
  'select id from public.bank_statement_line_matches where association_id = $1',
  [SEED_ASSOC]);
check('an owner sees no line states and no matches (bookkeeper-only)',
  cStates.length === 0 && cMatches.length === 0,
  `states=${cStates.length} matches=${cMatches.length}`);
await asUser(A);

// ---------------------------------------------------------------- summary -
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('FAILURES:');
  for (const f of failed) console.log(` - ${f.name}: ${f.evidence}`);
  process.exit(1);
}
