// DuesLedger Phase 5 database-rule proof — runs the REAL migrations
// (../../supabase/migrations, unmodified) + seed.sql against an embedded
// WASM Postgres (PGlite), then exercises the Phase 5 machinery:
//   * the compliance calendar: deadlines derive from the association's
//     own verified facts — and the SIRS/milestone gate is FAIL-FIRST:
//     an unverified building seeds nothing, a verified 3+ story
//     building seeds both, and unverifying removes them again;
//   * the 90/30/7 reminder engine: one send per threshold, ever;
//   * resale packets: the 10-business-day statutory clock, generation
//     freezing the snapshot from the live books (immutable even for
//     the service role), delivery closing the calendar deadline, and
//     board-only visibility (an owner of the very unit sees nothing);
//   * the standalone full export (checklist #6): frozen payload whose
//     balances are the ledger's own sums;
//   * projects & announcements: members read, only the board writes,
//     another association sees nothing — and there is no comments
//     table anywhere for a reply thread to live in;
//   * the owner-portal reads: association summary (the Phase 3
//     percent-funded, recomputed) and the board directory (names and
//     roles, no email addresses);
//   * close_association with Phase 5 rows in the way (the resale
//     packet's RESTRICT link is pre-deleted; the tombstone remains);
//   * the BACKUP RESTORE DRILL (checklist #8): every public table is
//     exported to per-table JSON files in the backup script's format,
//     loaded into a FRESH database built from the migrations alone,
//     and the books must reconcile — every fund's ledger sum equals
//     its restored balance view, row for row.
// No Supabase project, no network, $0.
//
// Run:  npm install && npm run test:phase5     (from this directory)

import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import {
  readFileSync, readdirSync, mkdtempSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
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
const F = 'ffffffff-ffff-4fff-8fff-ffffffffffff'; // stranger
const G = '99999999-9999-4999-8999-999999999999'; // owner of the unit in B's association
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
const phase5MigrationFiles = [
  '20261218000016_phase5_schema.sql',
  '20261218000017_phase5_functions.sql',
  '20261218000018_phase5_rls_close.sql',
];
check('all 3 Phase 5 migrations present (29 total with Stage 2, Questions, Invites + Invite www)',
  migrationFiles.length === 29 &&
    phase5MigrationFiles.every((f) => migrationFiles.includes(f)),
  `${migrationFiles.length} files`);

try {
  await db.exec(readFileSync(join(supabaseDir, 'seed.sql'), 'utf8'));
  record('seed.sql applies', true, 'applied cleanly');
} catch (e) {
  record('seed.sql applies', false, String(e.message || e));
}

// ---------------------------------------------------------------- setup ---
async function unitId(label, assoc = SEED_ASSOC) {
  return (await one(
    `select id from public.units where association_id = $1 and unit_label = $2`,
    [assoc, label])).id;
}
async function ownerRow(unit) {
  return await one(
    `select id, email from public.owners where unit_id = $1 and ownership_end is null`,
    [unit]);
}

const unit1 = await unitId('Unit 1');
const unit2 = await unitId('Unit 2');
const owner1 = await ownerRow(unit1);

await q(`insert into auth.users (id, email, raw_user_meta_data) values
  ($1, 'a@example.com', '{"full_name":"User A"}'),
  ($2, 'b@example.com', '{"full_name":"User B"}'),
  ($3, 'c@example.com', '{"full_name":"User C"}'),
  ($4, 'stranger@example.com', '{"full_name":"Stranger"}'),
  ($5, 'g@example.com', '{"full_name":"User G"}')`,
  [A, B, C, F, G]);
await q(`insert into public.memberships
  (association_id, user_id, role, is_primary_contact, accepted_at, portal_login_status)
  values ($1, $2, 'treasurer', true, now(), 'active')`, [SEED_ASSOC, A]);

await asSuper();
await q(`update public.owners set portal_user_id = $1 where id = $2`, [C, owner1.id]);
await q(`insert into public.memberships (association_id, user_id, role, portal_login_status)
         values ($1, $2, 'owner', 'active')`, [SEED_ASSOC, C]);

// B's own association, with one unit and one owner (G).
await asUser(B);
const assocB = (await one(
  `select public.create_association('B Palms Condominium Association, Inc.', 'B Palms', 'condo',
     '9 B Way', 'Tampa', 'FL', '33602', 1) as id`)).id;
await asSuper();
const bUnit = (await one(
  `insert into public.units (association_id, unit_label)
   values ($1, 'Unit 1') returning id`, [assocB])).id;
await q(`insert into public.owners (association_id, unit_id, display_name, email, ownership_start)
   values ($1, $2, 'Gail Owner', 'g@example.com', '2025-01-01')`,
  [assocB, bUnit]);
await q(`update public.owners set portal_user_id = $1
          where association_id = $2 and unit_id = $3`, [G, assocB, bUnit]);
await q(`insert into public.memberships (association_id, user_id, role, portal_login_status)
         values ($1, $2, 'owner', 'active')`, [assocB, G]);

// January charges for the seed association (Unit 1 owes $250).
await asUser(A);
await q(`select public.generate_charges($1, '2026-01')`, [SEED_ASSOC]);

// The database's own "today" — every derived-date expectation below is
// computed from it, so the suite is deterministic on any run date.
const today = (await one(`select current_date::text as d`)).d;
function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ------------------------------------------- the SIRS gate (fail-first) --
// A SIRS study exists, the building is 4 stories — but NOT verified.
await asSuper();
// (Dated older than the seed's traditional study on purpose: the
// owner summary reads the LATEST study, and the percent-funded check
// below is the Phase 3 traditional-study fixture. The calendar's
// SIRS derivation filters by study_type, so it finds this one.)
await q(`insert into public.reserve_studies
   (id, association_id, study_type, study_date, next_due_date, prepared_by)
   values ('a0000000-0000-4000-8000-000000000099', $1, 'sirs',
           '2024-06-01', '2027-03-01', 'Suncoast SIRS Group (SAMPLE)')`,
  [SEED_ASSOC]);

await asUser(A);
await q(`select public.set_building_facts($1, 4, false, '2027-06-15')`, [SEED_ASSOC]);
const syncUnverified = (await one(
  `select public.sync_compliance_deadlines($1) as r`, [SEED_ASSOC])).r;
const gatedOff = await one(
  `select count(*)::int as n from public.compliance_deadlines
    where association_id = $1 and deadline_type in ('sirs_due', 'milestone_inspection')`,
  [SEED_ASSOC]);
check('FAIL-FIRST: an unverified 3+ story building seeds NO SIRS or milestone deadline',
  syncUnverified.sirs_gate_open === false && gatedOff.n === 0,
  `gate=${syncUnverified.sirs_gate_open} gated rows=${gatedOff.n}`);

// Verify the facts → both gated items appear, on their own dates.
await q(`select public.set_building_facts($1, 4, true, '2027-06-15')`, [SEED_ASSOC]);
const syncVerified = (await one(
  `select public.sync_compliance_deadlines($1) as r`, [SEED_ASSOC])).r;
const gatedOn = await one(
  `select
     (select due_date::text from public.compliance_deadlines
       where association_id = $1 and deadline_type = 'sirs_due') as sirs_due,
     (select due_date::text from public.compliance_deadlines
       where association_id = $1 and deadline_type = 'milestone_inspection') as milestone_due`,
  [SEED_ASSOC]);
check('a verified 3+ story building seeds SIRS (study date) and milestone (board date)',
  syncVerified.sirs_gate_open === true &&
    gatedOn.sirs_due === '2027-03-01' && gatedOn.milestone_due === '2027-06-15',
  JSON.stringify(gatedOn));

// Drop the verified count below 3 → the gated claims disappear again.
await q(`select public.set_building_facts($1, 2, true, '2027-06-15')`, [SEED_ASSOC]);
await q(`select public.sync_compliance_deadlines($1)`, [SEED_ASSOC]);
const gatedGone = await one(
  `select count(*)::int as n from public.compliance_deadlines
    where association_id = $1 and deadline_type in ('sirs_due', 'milestone_inspection')`,
  [SEED_ASSOC]);
check('un-verifying the 3+ story fact removes the gated deadlines at the next sync',
  gatedGone.n === 0, `gated rows=${gatedGone.n}`);
await q(`select public.set_building_facts($1, 4, true, '2027-06-15')`, [SEED_ASSOC]);
await q(`select public.sync_compliance_deadlines($1)`, [SEED_ASSOC]);

// ------------------------------------------------ derived deadlines -------
const derived = await one(
  `select
     (select due_date::text from public.compliance_deadlines
       where association_id = $1 and deadline_type = 'state_annual_report') as annual_report,
     (select due_date::text from public.compliance_deadlines
       where association_id = $1 and deadline_type = 'budget_adoption') as budget_due`,
  [SEED_ASSOC]);
const expectedMay1 = (() => {
  const y = Number(today.slice(0, 4));
  const thisYear = `${y}-05-01`;
  return thisYear < today ? `${y + 1}-05-01` : thisYear;
})();
const expectedBudget = (() => {
  const y = Number(today.slice(0, 4));
  const thisYear = `${y}-01-01`;
  return thisYear < today ? `${y + 1}-01-01` : thisYear;
})();
check('the FL annual report derives to the next May 1; budget adoption to the next fiscal-year start',
  derived.annual_report === expectedMay1 && derived.budget_due === expectedBudget,
  `annual_report=${derived.annual_report} (want ${expectedMay1}), budget=${derived.budget_due} (want ${expectedBudget})`);

const countBefore = (await one(
  `select count(*)::int as n from public.compliance_deadlines where association_id = $1`,
  [SEED_ASSOC])).n;
await q(`select public.sync_compliance_deadlines($1)`, [SEED_ASSOC]);
const countAfter = (await one(
  `select count(*)::int as n from public.compliance_deadlines where association_id = $1`,
  [SEED_ASSOC])).n;
check('sync is idempotent — a second run creates nothing new',
  countBefore === countAfter, `${countBefore} -> ${countAfter}`);

// ------------------------------------------------- status recompute -------
async function makeDeadline(type, due) {
  const r = (await one(
    `select public.create_compliance_deadline($1, $2::deadline_type, $3::date, $4) as r`,
    [SEED_ASSOC, type, due, 'Suite fixture — board-entered'])).r;
  return r.deadline_id;
}
await asUser(A);
const overdueId = await makeDeadline('insurance_renewal', addDays(today, -1));
const soonId = await makeDeadline('annual_meeting', addDays(today, 10));
const upcomingId = await makeDeadline('custom', addDays(today, 200));
await q(`select public.sync_compliance_deadlines($1)`, [SEED_ASSOC]);
const statuses = await one(
  `select
     (select status::text from public.compliance_deadlines where id = $1) as overdue,
     (select status::text from public.compliance_deadlines where id = $2) as soon,
     (select status::text from public.compliance_deadlines where id = $3) as upcoming`,
  [overdueId, soonId, upcomingId]);
check('status recompute: past due is overdue, 10 days out is due_soon, 200 days out is upcoming',
  statuses.overdue === 'overdue' && statuses.soon === 'due_soon' &&
    statuses.upcoming === 'upcoming',
  JSON.stringify(statuses));

// ------------------------------------------------------ reminder engine ---
const nagId = await makeDeadline('custom', addDays(today, 30));
await q(`select public.generate_deadline_reminders($1)`, [SEED_ASSOC]);
let nagSends = await q(
  `select days_before from public.deadline_reminder_sends
    where deadline_id = $1 order by days_before`, [nagId]);
check('a deadline 30 days out generates exactly the 30-day nag',
  nagSends.length === 1 && nagSends[0].days_before === 30,
  JSON.stringify(nagSends));
const regen = (await one(
  `select public.generate_deadline_reminders($1) as r`, [SEED_ASSOC])).r;
const regenForNag = (regen.generated ?? [])
  .filter((g) => g.deadline_id === nagId).length;
nagSends = await q(
  `select days_before from public.deadline_reminder_sends where deadline_id = $1`,
  [nagId]);
check('generating again sends nothing twice (the threshold pair is the idempotency key)',
  regenForNag === 0 && nagSends.length === 1,
  `second run generated ${regenForNag} for this deadline; sends=${nagSends.length}`);
await q(`update public.compliance_deadlines set due_date = $2::date where id = $1`,
  [nagId, addDays(today, 7)]);
await q(`select public.generate_deadline_reminders($1)`, [SEED_ASSOC]);
nagSends = await q(
  `select days_before from public.deadline_reminder_sends
    where deadline_id = $1 order by days_before`, [nagId]);
check('moving the deadline inside 7 days generates the 7-day nag — and only that one',
  nagSends.length === 2 && nagSends[0].days_before === 7 && nagSends[1].days_before === 30,
  JSON.stringify(nagSends));

// ------------------------------------------------------- completion -------
await q(`select public.complete_compliance_deadline($1)`, [upcomingId]);
await q(`select public.sync_compliance_deadlines($1)`, [SEED_ASSOC]);
const doneRow = await one(
  `select status::text as s, completed_by_user_id::text as by
     from public.compliance_deadlines where id = $1`, [upcomingId]);
check('a completed deadline stays done through later syncs, with the completer recorded',
  doneRow.s === 'done' && doneRow.by === A, JSON.stringify(doneRow));

await asUser(C);
await expectRefused('an owner cannot sync the calendar',
  /only a board member/,
  () => q(`select public.sync_compliance_deadlines($1)`, [SEED_ASSOC]));
await expectRefused('an owner cannot complete a deadline',
  /only a board member/,
  () => q(`select public.complete_compliance_deadline($1)`, [soonId]));
await expectRefused('an owner cannot set building facts',
  /only a board member/,
  () => q(`select public.set_building_facts($1, 9, true)`, [SEED_ASSOC]));

// ------------------------------------------------------ resale packets ----
const bd = await one(
  `select public.add_business_days('2026-01-05', 10)::text as ten,
          public.add_business_days('2026-01-02', 1)::text as one`);
check('the estoppel clock: Mon Jan 5 + 10 business days = Mon Jan 19; Fri + 1 = Mon',
  bd.ten === '2026-01-19' && bd.one === '2026-01-05',
  JSON.stringify(bd));

await asUser(A);
const req1 = (await one(
  `select public.request_resale_packet($1, $2, 'Sunset Realty (SAMPLE)', 'agent@example.com',
     '2026-01-05T10:00:00Z') as r`, [SEED_ASSOC, unit1])).r;
check('packet intake stamps the statutory due date (10 business days out)',
  req1.status === 'requested' && String(req1.due_at).slice(0, 10) === '2026-01-19',
  JSON.stringify(req1));
const packet1 = req1.packet_id;

const gen1 = (await one(
  `select public.generate_resale_packet($1) as r`, [packet1])).r;
const snap1 = await one(
  `select status::text as s, snapshot, document_id::text as doc
     from public.resale_packets where id = $1`, [packet1]);
check('generation freezes a snapshot from the live books (Unit 1 owes its $250 January charge)',
  gen1.status === 'generated' &&
    Number(snap1.snapshot.balance.amount_due) === 250 &&
    snap1.snapshot.dues.length === 1 &&
    snap1.snapshot.unit.unit_label === 'Unit 1' && snap1.doc !== null,
  `amount_due=${snap1.snapshot.balance.amount_due} dues=${snap1.snapshot.dues.length}`);
const docRow = await one(
  `select category::text as c, visibility::text as v from public.documents where id = $1`,
  [snap1.doc]);
check('the generated packet files a board-only resale_packet document in the vault',
  docRow.c === 'resale_packet' && docRow.v === 'board_only', JSON.stringify(docRow));

await asService();
await expectRefused('the frozen snapshot cannot be edited — even by the service role',
  /frozen/,
  () => q(`update public.resale_packets set snapshot = '{}'::jsonb where id = $1`,
    [packet1]));
await asUser(A);
await expectRefused('a generated packet cannot be pushed back to requested (no direct update path exists)',
  /permission denied/,
  () => q(`update public.resale_packets set status = 'requested' where id = $1`,
    [packet1]));

// The packet's calendar deadline exists, on the statutory date.
await q(`select public.sync_compliance_deadlines($1)`, [SEED_ASSOC]);
const packetDeadline = await one(
  `select due_date::text as d, status::text as s from public.compliance_deadlines
    where association_id = $1 and source_ref = $2`,
  [SEED_ASSOC, `resale_packet:${packet1}`]);
check('sync raises a resale_packet_due deadline on the packet due date',
  packetDeadline && packetDeadline.d === '2026-01-19',
  JSON.stringify(packetDeadline));

const del1 = (await one(
  `select public.deliver_resale_packet($1, 'Sunset Realty (SAMPLE)') as r`,
  [packet1])).r;
const packetDeadlineAfter = await one(
  `select status::text as s from public.compliance_deadlines
    where association_id = $1 and source_ref = $2`,
  [SEED_ASSOC, `resale_packet:${packet1}`]);
check('delivery lands, and it closes the packet deadline with it',
  del1.status === 'delivered' && packetDeadlineAfter.s === 'done',
  `packet=${del1.status} deadline=${packetDeadlineAfter.s}`);
await expectRefused('a delivered packet cannot be delivered twice',
  /only a generated packet/,
  () => q(`select public.deliver_resale_packet($1, 'Again')`, [packet1]));

const req2 = (await one(
  `select public.request_resale_packet($1, $2, 'Second Sale (SAMPLE)') as r`,
  [SEED_ASSOC, unit2])).r;
await q(`select public.expire_resale_packet($1)`, [req2.packet_id]);
const expiredRow = await one(
  `select status::text as s from public.resale_packets where id = $1`,
  [req2.packet_id]);
check('an open packet can be expired by the board', expiredRow.s === 'expired',
  JSON.stringify(expiredRow));

await asUser(C);
const cPackets = await q(
  `select id from public.resale_packets where association_id = $1`, [SEED_ASSOC]);
check('an owner — even of the unit in the packet — cannot read the packet queue (PII + board business)',
  cPackets.length === 0, `rows=${cPackets.length}`);
await asUser(B);
const bPackets = await q(
  `select id from public.resale_packets where association_id = $1`, [SEED_ASSOC]);
await expectRefused('another association\'s board cannot generate this association\'s packet',
  /only a board member/,
  () => q(`select public.generate_resale_packet($1)`, [packet1]));
check('another association\'s board reads none of the seed association\'s packets',
  bPackets.length === 0, `rows=${bPackets.length}`);

// ------------------------------------------------------------ the export --
await asUser(A);
const exp1 = (await one(
  `select public.generate_full_export($1, 'full') as r`, [SEED_ASSOC])).r;
const expRow = await one(
  `select payload, download_expires_at > generated_at as expires_later
     from public.exports where id = $1`, [exp1.export_id]);
const ledgerCount = (await one(
  `select count(*)::int as n from public.ledger_entries where association_id = $1`,
  [SEED_ASSOC])).n;
const opFund = (expRow.payload.funds ?? [])
  .find((f) => f.fund_type === 'operating' && f.is_system);
const resFund = (expRow.payload.funds ?? [])
  .find((f) => f.fund_type === 'reserve' && f.is_system);
check('the full export freezes the whole association (32 units, every ledger entry)',
  expRow.payload.units.length === 32 &&
    expRow.payload.ledger_entries.length === ledgerCount &&
    exp1.counts.units === 32 && expRow.expires_later === true,
  `units=${expRow.payload.units.length} ledger=${expRow.payload.ledger_entries.length}/${ledgerCount}`);
// Charges post per fund (Phase 2), so after January's generation the
// balances are the openings plus 32 x the $190/$60 split.
check('export fund balances are the ledger\'s own sums ($18,920 operating / $40,170 reserve after January charges)',
  Number(opFund.balance) === 18920 && Number(resFund.balance) === 40170,
  `operating=${opFund.balance} reserve=${resFund.balance}`);

await asUser(C);
await expectRefused('an owner cannot run the full export',
  /only a board member/,
  () => q(`select public.generate_full_export($1, 'full')`, [SEED_ASSOC]));
await asUser(A);
await expectRefused('the owner-ledger scope is refused here — owners are served in the portal',
  /owner portal/,
  () => q(`select public.generate_full_export($1, 'owner_ledger')`, [SEED_ASSOC]));

// ---------------------------------------------- projects & announcements --
await asUser(A);
const proj = (await one(
  `insert into public.projects
     (association_id, title, status, scheduled_date, note, created_by_user_id)
   values ($1, 'Pool resurfacing', 'scheduled', '2027-03-10',
           'Pool deck closes for two weeks', $2) returning id`,
  [SEED_ASSOC, A]));
await q(`insert into public.announcements
   (association_id, title, body, created_by_user_id)
   values ($1, 'Water shutoff Tuesday', 'Water off 9am-1pm for valve work.', $2)`,
  [SEED_ASSOC, A]);

await asUser(C);
const cProjects = await q(
  `select title from public.projects where association_id = $1`, [SEED_ASSOC]);
const cAnn = await q(
  `select title from public.announcements where association_id = $1`, [SEED_ASSOC]);
check('owners read the projects list and the announcements on the portal',
  cProjects.length === 1 && cProjects[0].title === 'Pool resurfacing' &&
    cAnn.length === 1 && cAnn[0].title === 'Water shutoff Tuesday',
  `projects=${cProjects.length} announcements=${cAnn.length}`);
await expectRefused('an owner cannot post a project (board writes only)',
  /row-level security/,
  () => q(`insert into public.projects (association_id, title)
           values ($1, 'Owner project')`, [SEED_ASSOC]));
await expectRefused('an owner cannot post an announcement (one-way means one-way)',
  /row-level security/,
  () => q(`insert into public.announcements (association_id, title)
           values ($1, 'Owner announcement')`, [SEED_ASSOC]));

await asUser(B);
const bProjects = await q(
  `select id from public.projects where association_id = $1`, [SEED_ASSOC]);
const bAnn = await q(
  `select id from public.announcements where association_id = $1`, [SEED_ASSOC]);
const bUpdate = await q(
  `update public.projects set title = 'Hijacked' where id = $1 returning id`,
  [proj.id]);
check('another association sees none of the seed projects/announcements and cannot edit them',
  bProjects.length === 0 && bAnn.length === 0 && bUpdate.length === 0,
  `projects=${bProjects.length} announcements=${bAnn.length} updated=${bUpdate.length}`);

await asSuper();
const commentTables = await one(
  `select count(*)::int as n from information_schema.tables
    where table_schema = 'public' and table_name like '%comment%'`);
check('there is no comments table anywhere — announcements cannot grow a reply thread',
  commentTables.n === 0, `comment tables=${commentTables.n}`);

// ------------------------------------------------- owner-portal reads -----
await asUser(C);
const summary = (await one(
  `select public.get_owner_association_summary($1) as r`, [SEED_ASSOC])).r;
check('owner summary: fund balances are CASH (opening cash only — the January charges are billed, not collected); reserves 61.99% funded',
  Number(summary.funds.operating_balance) === 12840 &&
    Number(summary.funds.reserve_balance) === 38250 &&
    Number(summary.reserve.percent_funded) === 61.99 &&
    Number(summary.reserve.required_total) === 61700,
  JSON.stringify(summary.funds) + ' ' + JSON.stringify(summary.reserve));
check('owner summary: the annual budget is the live schedules annualized ($250 x 12 x 32 = $96,000)',
  Number(summary.budget.annual_dues_total) === 96000 &&
    Number(summary.budget.schedules[0].annual_per_unit) === 3000,
  JSON.stringify(summary.budget));
const directory = (await one(
  `select public.get_board_directory($1) as r`, [SEED_ASSOC])).r;
check('the board directory gives owners names and roles — and no email addresses',
  Array.isArray(directory) && directory.length === 1 &&
    directory[0].role === 'treasurer' && directory[0].name === 'User A' &&
    !('email' in directory[0]),
  JSON.stringify(directory));
await expectRefused('an owner of one association cannot pull another association\'s summary',
  /only a member/,
  () => q(`select public.get_owner_association_summary($1)`, [assocB]));
await asUser(F);
await expectRefused('a stranger cannot pull the board directory',
  /only a member/,
  () => q(`select public.get_board_directory($1)`, [SEED_ASSOC]));

// ------------------------------------------- close with Phase 5 rows ------
// A throwaway association carrying every new kind of row, closed the
// supported way: the resale packet's RESTRICT link must not block it.
await asUser(B);
const assocC = (await one(
  `select public.create_association('C Palms Condominium Association, Inc.', 'C Palms', 'condo',
     '7 C Way', 'Tampa', 'FL', '33603', 1) as id`)).id;
await asSuper();
const cUnit = (await one(
  `insert into public.units (association_id, unit_label)
   values ($1, 'Unit 1') returning id`, [assocC])).id;
await q(`insert into public.owners (association_id, unit_id, display_name, email, ownership_start)
         values ($1, $2, 'Cee Owner', 'cee@example.com', '2025-01-01')`,
  [assocC, cUnit]);
await asUser(B);
await q(`select public.request_resale_packet($1, $2, 'C Sale (SAMPLE)')`,
  [assocC, cUnit]);
await q(`insert into public.projects (association_id, title, created_by_user_id)
         values ($1, 'Gate motor', $2)`, [assocC, B]);
await q(`insert into public.announcements (association_id, title, created_by_user_id)
         values ($1, 'AGM next month', $2)`, [assocC, B]);
await q(`select public.create_compliance_deadline($1, 'custom', '2027-01-15', 'Suite fixture')`,
  [assocC]);
await q(`select public.generate_full_export($1, 'full')`, [assocC]);
const closed = (await one(
  `select public.close_association($1, 'C Palms Condominium Association, Inc.') as r`,
  [assocC])).r;
await asSuper();
const leftovers = await one(
  `select
     (select count(*)::int from public.resale_packets where association_id = $1) as packets,
     (select count(*)::int from public.projects where association_id = $1) as projects,
     (select count(*)::int from public.announcements where association_id = $1) as announcements,
     (select count(*)::int from public.compliance_deadlines where association_id = $1) as deadlines,
     (select count(*)::int from public.exports where association_id = $1) as exports,
     (select count(*)::int from public.association_closures where association_id = $1) as tombstones`,
  [assocC]);
check('close_association still works with Phase 5 rows present — everything goes, the tombstone stays',
  closed.closed === true && leftovers.packets === 0 && leftovers.projects === 0 &&
    leftovers.announcements === 0 && leftovers.deadlines === 0 &&
    leftovers.exports === 0 && leftovers.tombstones === 1,
  JSON.stringify(leftovers));

// ------------------------------------------------- RESTORE DRILL ----------
// Export every public table from db (the drill database) into the
// backup script's per-table JSON files, then restore into a fresh
// database built from the migrations alone and reconcile the books.
await asSuper();
const tableRows = await q(
  `select table_name from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE'
    order by table_name`);
const exportDir = mkdtempSync(join(tmpdir(), 'duesledger-drill-'));
const exported = {};
for (const { table_name } of tableRows) {
  const rows = await q(`select * from public."${table_name}"`);
  exported[table_name] = rows;
  writeFileSync(
    join(exportDir, `${table_name}.json`),
    JSON.stringify({ table: table_name, rows }, null, 2));
}
const exportedCounts = Object.fromEntries(
  Object.entries(exported).map(([t, rows]) => [t, rows.length]));
check('backup export wrote one JSON file per public table',
  tableRows.length >= 30 &&
    Object.keys(exportedCounts).length === tableRows.length,
  `${tableRows.length} tables, ${Object.values(exportedCounts).reduce((a, b) => a + b, 0)} rows -> ${exportDir}`);

const db2 = new PGlite({ extensions: { citext, pgcrypto } });
await db2.exec(STUB_SQL);
for (const f of migrationFiles) {
  await db2.exec(readFileSync(join(supabaseDir, 'migrations', f), 'utf8'));
}
// Restore runs as the database owner with replication role: foreign
// keys and guard triggers are off for the load itself (that is what
// a restore IS — the same reason the drill database is disposable).
await db2.exec(`set session_replication_role = 'replica';`);
function paramValue(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') return JSON.stringify(v);
  return v;
}
for (const [table, rows] of Object.entries(exported)) {
  const onDisk = JSON.parse(
    readFileSync(join(exportDir, `${table}.json`), 'utf8')).rows;
  for (const row of onDisk) {
    const cols = Object.keys(row);
    const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
    await db2.query(
      `insert into public."${table}" (${cols.map((c) => `"${c}"`).join(', ')})
       values (${placeholders})`,
      cols.map((c) => paramValue(row[c])));
  }
}
await db2.exec(`set session_replication_role = 'origin';`);

let countMismatches = 0;
for (const [table, rows] of Object.entries(exported)) {
  const restored = await db2.query(
    `select count(*)::int as n from public."${table}"`);
  if (restored.rows[0].n !== rows.length) countMismatches += 1;
}
check('restore drill: every table came back with exactly its exported row count',
  countMismatches === 0,
  `${Object.keys(exported).length} tables compared, ${countMismatches} mismatched`);

const fundRecon = await db2.query(
  `select count(*)::int as mismatched from public.fund_balances fb
    where fb.balance <> coalesce((
      select sum(le.amount) from public.ledger_entries le
      where le.fund_id = fb.fund_id), 0)`);
const totals = await db2.query(
  `select
     (select coalesce(sum(amount), 0)::text from public.ledger_entries) as ledger_total,
     (select count(*)::int from public.ledger_entries) as ledger_rows`);
const totalsBefore = await one(
  `select coalesce(sum(amount), 0)::text as ledger_total,
          count(*)::int as ledger_rows from public.ledger_entries`);
check('restore drill: balances reconcile after restore — every fund view equals its ledger sum',
  fundRecon.rows[0].mismatched === 0 &&
    totals.rows[0].ledger_total === totalsBefore.ledger_total &&
    totals.rows[0].ledger_rows === totalsBefore.ledger_rows,
  `fund mismatches=${fundRecon.rows[0].mismatched}, ledger ${totals.rows[0].ledger_rows} rows / ${totals.rows[0].ledger_total} (was ${totalsBefore.ledger_rows} / ${totalsBefore.ledger_total})`);

// ---------------------------------------------------------------- summary -
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('FAILURES:');
  for (const f of failed) console.log(` - ${f.name}: ${f.evidence}`);
  process.exit(1);
}
