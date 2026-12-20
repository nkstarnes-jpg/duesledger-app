// DuesLedger Phase 4 database-rule proof — runs the REAL migrations
// (../../supabase/migrations, unmodified) + seed.sql against an embedded
// WASM Postgres (PGlite), then exercises the Phase 4 machinery:
//   * magic-link owner login's back half: the claim_owner_portal RPC
//     links a freshly signed-in user to the owner record carrying
//     their email and grants the owner membership (the OTP email
//     round-trip itself is Supabase Auth's own machinery);
//   * owner isolation: an owner sees exactly their own unit's data and
//     owner-visible documents — nothing of another unit's, nothing of
//     another association's (money-path checklist #7);
//   * the document vault: the redaction-attestation gate on publishing
//     a document to owners, and the audit row it leaves;
//   * voting: one ballot per unit, double-vote refusal, delinquency
//     eligibility, results hidden from owners until the vote closes;
//   * expenses: the entry lands in the fund the treasurer named, the
//     receipt must belong to the association, and a reversal restores
//     the fund without touching the original entry;
//   * Mark Check Received: a paper check recorded through
//     record_manual_payment allocates and posts EXACTLY like an
//     electronic payment of the same charge (same split, same status),
//     and keeps its check number;
//   * close_association: name-confirmation and board guards, the flag
//     forgery that does nothing, and a full close of a lived-in
//     association — export snapshot returned, tombstone left, every
//     child row gone, the other association untouched, and the
//     safeguards still armed afterwards.
// No Supabase project, no Stripe account, no network, $0.
//
// Run:  npm install && npm run test:phase4     (from this directory)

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
const D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'; // signs in by magic link; Unit 2's owner email
const F = 'ffffffff-ffff-4fff-8fff-ffffffffffff'; // stranger; email matches no owner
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
const phase4MigrationFiles = [
  '20261218000013_phase4_schema.sql',
  '20261218000014_phase4_functions.sql',
  '20261218000015_phase4_rls_close.sql',
];
check('all 3 Phase 4 migrations present (29 total with Phase 5, Stage 2, Questions, Invites + Invite www)',
  migrationFiles.length === 29 &&
    phase4MigrationFiles.every((f) => migrationFiles.includes(f)),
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
async function chargeFor(unit, period) {
  return await one(
    `select id from public.charges where unit_id = $1 and period = $2`,
    [unit, period]);
}
async function ledgerSum(fundId) {
  return (await one(
    `select coalesce(sum(amount), 0)::text as s
       from public.ledger_entries where fund_id = $1`, [fundId])).s;
}
async function unitBalance(unit) {
  return (await one(
    `select coalesce(sum(amount), 0)::text as s
       from public.ledger_entries where unit_id = $1`, [unit])).s;
}

const unit1 = await unitId('Unit 1');
const unit2 = await unitId('Unit 2');
const unit3 = await unitId('Unit 3');
const owner1 = await ownerRow(unit1);
const owner2 = await ownerRow(unit2);

// D signs up with the email on Unit 2's owner record — that is the
// whole magic-link fixture: inbox control proven by Supabase Auth,
// identity matched here by email.
await q(`insert into auth.users (id, email, raw_user_meta_data) values
  ($1, 'a@example.com', '{"full_name":"User A"}'),
  ($2, 'b@example.com', '{"full_name":"User B"}'),
  ($3, 'c@example.com', '{"full_name":"User C"}'),
  ($4, $5, '{"full_name":"Unit Two Owner"}'),
  ($6, 'stranger@example.com', '{"full_name":"Stranger"}'),
  ($7, 'g@example.com', '{"full_name":"User G"}')`,
  [A, B, C, D, owner2.email, F, G]);
await q(`insert into public.memberships
  (association_id, user_id, role, is_primary_contact, accepted_at, portal_login_status)
  values ($1, $2, 'treasurer', true, now(), 'active')`, [SEED_ASSOC, A]);

// C is Unit 1's portal owner the Phase 1 way (direct link + membership).
await asSuper();
await q(`update public.owners set portal_user_id = $1 where id = $2`, [C, owner1.id]);
await q(`insert into public.memberships (association_id, user_id, role, portal_login_status)
         values ($1, $2, 'owner', 'active')`, [SEED_ASSOC, C]);
await q(`update public.associations
         set stripe_connect_account_id = 'acct_test_sunset'
         where id = $1`, [SEED_ASSOC]);

// B's own association, with one unit, one owner (G), a dues schedule.
await asUser(B);
const assocB = (await one(
  `select public.create_association('B Palms Condominium Association, Inc.', 'B Palms', 'condo',
     '9 B Way', 'Tampa', 'FL', '33602', 1) as id`)).id;
await asSuper();
const bUnit = (await one(
  `insert into public.units (association_id, unit_label)
   values ($1, 'Unit 1') returning id`, [assocB])).id;
const bOwner = (await one(
  `insert into public.owners (association_id, unit_id, display_name, email, ownership_start)
   values ($1, $2, 'Gail Owner', 'g@example.com', '2025-01-01') returning id`,
  [assocB, bUnit])).id;
await q(`insert into public.dues_schedules
   (association_id, name, amount_per_unit, cadence, operating_portion,
    reserve_portion, effective_from, late_fee_rule)
   values ($1, '2026 dues', 200.00, 'monthly', 150.00, 50.00, '2026-01-01',
           '{"grace_days": 10, "fee_type": "flat", "fee_amount": 25}'::jsonb)`,
  [assocB]);
const bOpFund = (await one(
  `select id from public.funds
    where association_id = $1 and fund_type = 'operating' and is_system`,
  [assocB])).id;
const bResFund = (await one(
  `select id from public.funds
    where association_id = $1 and fund_type = 'reserve' and is_system`,
  [assocB])).id;

// January charges for both associations.
await asUser(A);
const gen = (await one(
  `select public.generate_charges($1, '2026-01') as r`, [SEED_ASSOC])).r;
check('January charges generated for the seed association (32 x $250)',
  gen.created === 32, JSON.stringify(gen));
const janCharge1 = await chargeFor(unit1, '2026-01');
const janCharge2 = await chargeFor(unit2, '2026-01');
await asUser(B);
await q(`select public.generate_charges($1, '2026-01')`, [assocB]);
const bJanCharge = await chargeFor(bUnit, '2026-01');

// ------------------------------------------- magic-link claim -------------
await asUser(D);
const dBefore = await one(
  `select
     (select count(*)::int from public.owners where portal_user_id = $1) as linked,
     (select count(*)::int from public.memberships where user_id = $1) as memberships,
     (select count(*)::int from public.charges where association_id = $2) as charges_seen`,
  [D, SEED_ASSOC]);
check('before the claim, the magic-link user is linked to nothing and sees no charges',
  dBefore.linked === 0 && dBefore.memberships === 0 && dBefore.charges_seen === 0,
  JSON.stringify(dBefore));

const claim1 = (await one(`select public.claim_owner_portal() as r`)).r;
check('claim links the owner record carrying the login email and grants the owner membership',
  claim1.owners_linked === 1 && claim1.memberships_granted === 1,
  JSON.stringify(claim1));
const dAfter = await one(
  `select
     (select portal_user_id from public.owners where id = $1) as linked_to,
     (select role::text from public.memberships
       where user_id = $2 and association_id = $3) as role,
     (select count(*)::int from public.charges where unit_id = $4) as own_charges,
     (select count(*)::int from public.charges
       where association_id = $3 and unit_id <> $4) as other_charges`,
  [owner2.id, D, SEED_ASSOC, unit2]);
check('after the claim: Unit 2 is linked to the login, role is owner, only Unit 2 charges are visible',
  dAfter.linked_to === D && dAfter.role === 'owner' &&
    dAfter.own_charges === 1 && dAfter.other_charges === 0,
  JSON.stringify(dAfter));
const claim2 = (await one(`select public.claim_owner_portal() as r`)).r;
check('the claim is idempotent (second sign-in: still linked, no duplicate membership)',
  claim2.owners_linked === 1 && claim2.memberships_granted === 0,
  JSON.stringify(claim2));

await asUser(F);
const claimF = (await one(`select public.claim_owner_portal() as r`)).r;
const fSees = await q(
  `select id from public.charges where association_id = $1`, [SEED_ASSOC]);
check('a login whose email matches no owner record claims nothing and sees nothing',
  claimF.owners_linked === 0 && claimF.memberships_granted === 0 &&
    fSees.length === 0,
  `claim=${JSON.stringify(claimF)} charges=${fSees.length}`);

// ------------------------------------------- owner isolation --------------
await asUser(C);
const cView = await one(
  `select
     (select count(*)::int from public.charges where unit_id = $1) as own_charges,
     (select count(*)::int from public.charges
       where association_id = $2 and unit_id <> $1) as other_charges,
     (select count(*)::int from public.associations where id = $3) as other_assoc,
     (select count(*)::int from public.documents where association_id = $2) as docs_seen`,
  [unit1, SEED_ASSOC, assocB]);
check('owner of Unit 1: own charges only, no other association, only the owners-visible side of the vault',
  cView.own_charges === 1 && cView.other_charges === 0 &&
    cView.other_assoc === 0 && cView.docs_seen === 0,
  JSON.stringify(cView));
await expectRefused('an owner cannot reach the board-only expense machinery',
  /only a board member/,
  () => q(`select public.record_expense($1, $2, 10.00, 'repairs', 'Vendor')`,
    [SEED_ASSOC, SEED_OP_FUND]));

// ------------------------------------------- documents --------------------
await asUser(A);
const budgetDoc = (await one(
  `insert into public.documents
     (association_id, category, title, visibility, uploaded_by_user_id)
   values ($1, 'budget', '2026 Budget (SAMPLE)', 'board_only', $2) returning id`,
  [SEED_ASSOC, A])).id;
await expectRefused('publishing to owners without the redaction attestation is refused',
  /attest it has been reviewed and redacted/,
  () => q(`select public.set_document_visibility($1, 'owners', false)`, [budgetDoc]));
await asUser(C);
await expectRefused('an owner cannot publish documents',
  /only a board member/,
  () => q(`select public.set_document_visibility($1, 'owners', true)`, [budgetDoc]));
await asUser(A);
const flip = (await one(
  `select public.set_document_visibility($1, 'owners', true) as r`, [budgetDoc])).r;
const docRow = await one(
  `select visibility::text as v, redacted,
          redaction_attested_by_user_id::text as by
     from public.documents where id = $1`, [budgetDoc]);
const flipAudit = await one(
  `select count(*)::int as n from public.audit_log
    where association_id = $1 and action = 'document_visibility'
      and entity_id = $2`, [SEED_ASSOC, budgetDoc]);
check('with the attestation, the document publishes: owners-visible, attestation stamped, audit row written',
  flip.visibility === 'owners' && docRow.v === 'owners' &&
    docRow.redacted === true && docRow.by === A && flipAudit.n === 1,
  `doc=${JSON.stringify(docRow)} audit=${flipAudit.n}`);
await asUser(C);
const cDocs = await q(
  `select title from public.documents where association_id = $1`, [SEED_ASSOC]);
check('the owner now sees exactly the published document (the board-only reserve study stays hidden)',
  cDocs.length === 1 && cDocs[0].title.includes('2026 Budget'),
  JSON.stringify(cDocs));
await asUser(B);
const bDocs = await q(
  `select id from public.documents where association_id = $1`, [SEED_ASSOC]);
check('another association\'s treasurer sees none of these documents',
  bDocs.length === 0, `rows=${bDocs.length}`);
await asUser(A);
await q(`select public.set_document_visibility($1, 'board_only', false)`, [budgetDoc]);
await asUser(C);
const cDocs2 = await q(
  `select id from public.documents where association_id = $1 and id = $2`,
  [SEED_ASSOC, budgetDoc]);
check('unpublishing takes the document back out of owner view',
  cDocs2.length === 0, `rows=${cDocs2.length}`);

// ------------------------------------------- voting -----------------------
await asUser(A);
const vote1 = (await one(
  `insert into public.votes
     (association_id, question, options, created_by_user_id)
   values ($1, 'Approve the 2027 budget?', '["Yes","No"]'::jsonb, $2)
   returning id`, [SEED_ASSOC, A])).id;
await asUser(C);
await expectRefused('a ballot cannot be cast while the vote is still a draft',
  /not open/,
  () => q(`select public.cast_ballot($1, $2, 'Yes')`, [vote1, unit1]));
await asUser(A);
await q(`update public.votes set status = 'open' where id = $1`, [vote1]);
const res0 = (await one(
  `select public.get_vote_results($1) as r`, [vote1])).r;
check('board sees empty totals before any ballot (every option present at zero)',
  res0.ballots_cast === 0 && res0.totals.Yes === 0 && res0.totals.No === 0,
  JSON.stringify(res0));

await asUser(C);
const cast1 = (await one(
  `select public.cast_ballot($1, $2, 'Yes') as r`, [vote1, unit1])).r;
check('the Unit 1 owner casts a ballot', !!cast1.ballot_id, JSON.stringify(cast1));
await expectRefused('a second ballot for the same unit is refused (one unit, one vote)',
  /already cast a ballot/,
  () => q(`select public.cast_ballot($1, $2, 'No')`, [vote1, unit1]));
await expectRefused('an owner cannot cast a ballot for someone else\'s unit',
  /only the unit's current owner/,
  () => q(`select public.cast_ballot($1, $2, 'No')`, [vote1, unit2]));
await asUser(D);
await q(`select public.cast_ballot($1, $2, 'No')`, [vote1, unit2]);
const resOwnerOpen = (await one(
  `select public.get_vote_results($1) as r`, [vote1])).r;
check('while the vote is open, an owner sees turnout but NOT the totals',
  resOwnerOpen.totals === null && resOwnerOpen.ballots_cast === 2,
  JSON.stringify(resOwnerOpen));
await asUser(A);
const resBoardOpen = (await one(
  `select public.get_vote_results($1) as r`, [vote1])).r;
check('the board sees live totals (Yes 1, No 1) and the ballots are on record',
  resBoardOpen.totals.Yes === 1 && resBoardOpen.totals.No === 1 &&
    resBoardOpen.ballots_cast === 2,
  JSON.stringify(resBoardOpen));
const boardBallots = await q(
  `select unit_id, choice from public.ballots where vote_id = $1`, [vote1]);
check('the board can audit who voted and how (the association\'s record)',
  boardBallots.length === 2, `rows=${boardBallots.length}`);
await asUser(C);
const cBallots = await q(
  `select unit_id from public.ballots where vote_id = $1`, [vote1]);
check('an owner sees only their own unit\'s ballot row, never another unit\'s',
  cBallots.length === 1 && cBallots[0].unit_id === unit1,
  JSON.stringify(cBallots));
await asUser(B);
await expectRefused('a non-member cannot read another association\'s results',
  /only a member of this association/,
  () => q(`select public.get_vote_results($1)`, [vote1]));

// Delinquency eligibility: Unit 1 still owes January; Unit 2 gets paid
// up by check first (the treasurer's paper path), then may vote.
await asUser(A);
const vote2 = (await one(
  `insert into public.votes
     (association_id, question, options, exclude_delinquent, created_by_user_id)
   values ($1, 'Paint the clubhouse?', '["Blue","Green"]'::jsonb, true, $2)
   returning id`, [SEED_ASSOC, A])).id;
await q(`update public.votes set status = 'open' where id = $1`, [vote2]);
await asUser(C);
await expectRefused('a unit with a balance due is refused when the vote excludes delinquent units',
  /limited to owners who are current/,
  () => q(`select public.cast_ballot($1, $2, 'Blue')`, [vote2, unit1]));
await asUser(A);
await q(`select public.record_manual_payment($1, $2, $3, 'check', 250.00)`,
  [SEED_ASSOC, unit2, janCharge2.id]);
check('Unit 2 is paid up after the treasurer records its January check',
  (await unitBalance(unit2)) === '0.00', `balance=${await unitBalance(unit2)}`);
await asUser(D);
await expectRefused('a choice that is not one of the options is refused',
  /not one of this vote's options/,
  () => q(`select public.cast_ballot($1, $2, 'Purple')`, [vote2, unit2]));
const cast2 = (await one(
  `select public.cast_ballot($1, $2, 'Blue') as r`, [vote2, unit2])).r;
check('the paid-up unit casts on the delinquency-filtered vote', !!cast2.ballot_id,
  JSON.stringify(cast2));

await asUser(A);
await q(`update public.votes set status = 'closed' where id = $1`, [vote1]);
await asUser(C);
const resClosed = (await one(
  `select public.get_vote_results($1) as r`, [vote1])).r;
check('once the vote closes, owners see the published totals (Yes 1, No 1)',
  resClosed.totals !== null && resClosed.totals.Yes === 1 &&
    resClosed.totals.No === 1 && resClosed.status === 'closed',
  JSON.stringify(resClosed));
await asUser(D);
await expectRefused('no ballots are accepted after the vote closes',
  /not open/,
  () => q(`select public.cast_ballot($1, $2, 'Yes')`, [vote1, unit2]));

// Migration 22: the description and closed_at columns the Phase 4
// code was written against (the live table was missing both, and
// creating a poll failed with a schema-cache error).
await asUser(A);
const vote3 = (await one(
  `insert into public.votes
     (association_id, question, description, options, created_by_user_id)
   values ($1, 'Repave the lot in spring?', 'The bid from SealCo is good through March.',
           '["Yes","No"]'::jsonb, $2)
   returning id, description`, [SEED_ASSOC, A]));
check('a vote carries its details (description) — migration 22 column',
  vote3.description === 'The bid from SealCo is good through March.',
  JSON.stringify(vote3));
await q(`update public.votes
            set status = 'closed', closed_at = now()
          where id = $1`, [vote3.id]);
const vote3Closed = await one(
  `select closed_at is not null as stamped from public.votes where id = $1`,
  [vote3.id]);
check('closing a vote stamps closed_at — migration 22 column',
  vote3Closed.stamped === true, JSON.stringify(vote3Closed));

// ------------------------------------------- expenses ---------------------
await asUser(A);
const opBefore = await ledgerSum(SEED_OP_FUND);
const exp1 = (await one(
  `select public.record_expense($1, $2, 450.00, 'landscaping', 'GreenLawn Services',
     '2026-01-15', 'January grounds', null) as r`,
  [SEED_ASSOC, SEED_OP_FUND])).r;
const opAfter = await ledgerSum(SEED_OP_FUND);
check('an operating expense lands in the operating fund only (-$450)',
  Number(opAfter) === Number(opBefore) - 450 && !!exp1.expense_id,
  `before=${opBefore} after=${opAfter}`);
const expRow = await one(
  `select e.amount::text as amt, e.category, e.vendor,
          le.entry_type::text as lt, le.amount::text as le_amt,
          le.unit_id is null as assoc_level
     from public.expenses e
     join public.ledger_entries le on le.id = e.ledger_entry_id
    where e.id = $1`, [exp1.expense_id]);
check('the expense record points at its ledger entry (expense, -$450, association-level)',
  expRow.amt === '450.00' && expRow.lt === 'expense' &&
    expRow.le_amt === '-450.00' && expRow.assoc_level === true,
  JSON.stringify(expRow));

const resBefore = await ledgerSum(SEED_RES_FUND);
const exp2 = (await one(
  `select public.record_expense($1, $2, 1200.00, 'roof', 'Suncoast Roofing',
     '2026-01-20', 'Inspection', $3) as r`,
  [SEED_ASSOC, SEED_RES_FUND, budgetDoc])).r;
check('a reserve expense with a vault receipt lands in the reserve fund (-$1,200)',
  Number(await ledgerSum(SEED_RES_FUND)) === Number(resBefore) - 1200 &&
    !!exp2.expense_id,
  `before=${resBefore} after=${await ledgerSum(SEED_RES_FUND)}`);
await asUser(B);
await expectRefused('a receipt from another association is refused',
  /receipt document does not belong/,
  () => q(`select public.record_expense($1, $2, 10.00, 'other', 'X', null, null, $3)`,
    [assocB, bOpFund, budgetDoc]));
await expectRefused('an expense cannot be charged to another association\'s fund',
  /fund does not belong/,
  () => q(`select public.record_expense($1, $2, 10.00, 'other', 'X')`,
    [assocB, SEED_OP_FUND]));
await asUser(A);
const rev = (await one(
  `select public.reverse_expense($1, 'wrong vendor — rebooked') as r`,
  [exp1.expense_id])).r;
check('reversing the expense restores the operating fund; the original entry is untouched',
  Number(await ledgerSum(SEED_OP_FUND)) === Number(opBefore) &&
    !!rev.reversal_entry_id,
  `op=${await ledgerSum(SEED_OP_FUND)} expected=${opBefore}`);
const origEntry = await one(
  `select le.amount::text as amt
     from public.expenses e
     join public.ledger_entries le on le.id = e.ledger_entry_id
    where e.id = $1`, [exp1.expense_id]);
check('the original expense entry still reads -$450 (history is never edited)',
  origEntry.amt === '-450.00', JSON.stringify(origEntry));
await expectRefused('an expense cannot be reversed twice',
  /already been reversed/,
  () => q(`select public.reverse_expense($1)`, [exp1.expense_id]));
await asUser(C);
const cExpenses = await q(
  `select id from public.expenses where association_id = $1`, [SEED_ASSOC]);
check('owners cannot read the expense records (bookkeeper-only)',
  cExpenses.length === 0, `rows=${cExpenses.length}`);

// --------------------------------- Mark Check Received parity -------------
await asUser(A);
await q(`select public.generate_charges($1, '2026-02')`, [SEED_ASSOC]);
const febCharge1 = await chargeFor(unit1, '2026-02');
const febCharge2 = await chargeFor(unit2, '2026-02');

// Electronic path for Unit 1: the Phase 2 state machine, driven the
// way the webhook drives it (service role).
await asService();
const elecPay = (await one(
  `insert into public.payments
     (association_id, unit_id, owner_id, charge_id, method,
      stripe_payment_intent_id, stripe_connect_account_id, amount,
      processing_fee, fee_disclosed_at, status)
   values ($1, $2, $3, $4, 'ach', 'pi_phase4_elec', 'acct_test_sunset',
           252.02, 2.02, now(), 'pending') returning id`,
  [SEED_ASSOC, unit1, owner1.id, febCharge1.id])).id;
await q(`select public.apply_payment_transition($1, 'processing', null, null, null)`, [elecPay]);
await q(`select public.apply_payment_transition($1, 'succeeded', null, null, null)`, [elecPay]);

// Paper path for Unit 2: Mark Check Received, with the check number.
await asUser(A);
const checkPay = (await one(
  `select public.record_manual_payment($1, $2, $3, 'check', 250.00,
     '2026-02-03', 'Check received at the annual meeting', '1042') as r`,
  [SEED_ASSOC, unit2, febCharge2.id])).r;

async function paymentPosting(paymentId) {
  const rows = await q(
    `select f.fund_type::text as fund, le.amount::text as amt
       from public.ledger_entries le
       join public.funds f on f.id = le.fund_id
      where le.source_type = 'payment' and le.source_id = $1
      order by f.fund_type`, [paymentId]);
  return Object.fromEntries(rows.map((r) => [r.fund, r.amt]));
}
async function chargeStatus(chargeId) {
  return (await one(
    `select status::text as s from public.charges where id = $1`,
    [chargeId])).s;
}
async function allocated(chargeId) {
  return (await one(
    `select coalesce(sum(amount), 0)::text as s
       from public.payment_allocations where charge_id = $1`, [chargeId])).s;
}
const elecPost = await paymentPosting(elecPay);
const checkPost = await paymentPosting(checkPay.payment_id);
check('check and electronic payments post the identical fund split (operating -$190, reserve -$60)',
  elecPost.operating === '-190.00' && elecPost.reserve === '-60.00' &&
    JSON.stringify(elecPost) === JSON.stringify(checkPost),
  `elec=${JSON.stringify(elecPost)} check=${JSON.stringify(checkPost)}`);
check('both charges read paid, both allocations are the full $250',
  (await chargeStatus(febCharge1.id)) === 'paid' &&
    (await chargeStatus(febCharge2.id)) === 'paid' &&
    (await allocated(febCharge1.id)) === '250.00' &&
    (await allocated(febCharge2.id)) === '250.00',
  `c1=${await chargeStatus(febCharge1.id)} c2=${await chargeStatus(febCharge2.id)}`);
const checkRow = await one(
  `select method::text as m, check_number, status::text as s
     from public.payments where id = $1`, [checkPay.payment_id]);
const elecRow = await one(
  `select check_number from public.payments where id = $1`, [elecPay]);
check('the check payment keeps its number on the record (check #1042); the electronic one has none',
  checkRow.m === 'check' && checkRow.check_number === '1042' &&
    checkRow.s === 'succeeded' && elecRow.check_number === null,
  JSON.stringify(checkRow));
const checkMemos = await q(
  `select memo from public.ledger_entries
    where source_type = 'payment' and source_id = $1`, [checkPay.payment_id]);
const elecMemos = await q(
  `select memo from public.ledger_entries
    where source_type = 'payment' and source_id = $1`, [elecPay]);
check('the treasurer\'s memo rides into the ledger entries (migration 22); the electronic payment\'s entries carry none',
  checkMemos.length > 0 &&
    checkMemos.every((r) => r.memo.includes('Check received at the annual meeting')) &&
    elecMemos.every((r) => !r.memo.includes('annual meeting')),
  JSON.stringify(checkMemos.map((r) => r.memo)));

// --------------------------------- close association ----------------------
// Give B's association a lived-in set of books first: G claims the
// portal, pays January by check, B records an expense and a reserve
// component, a vote is held, and a handover packet is generated.
await asUser(G);
const claimG = (await one(`select public.claim_owner_portal() as r`)).r;
check('B\'s owner claims the portal the same way (email match)',
  claimG.owners_linked === 1 && claimG.memberships_granted === 1,
  JSON.stringify(claimG));
await asUser(B);
await q(`select public.record_manual_payment($1, $2, $3, 'check', 200.00, null, null, '77')`,
  [assocB, bUnit, bJanCharge.id]);
const bExpense = (await one(
  `select public.record_expense($1, $2, 25.00, 'supplies', 'Corner Hardware') as r`,
  [assocB, bOpFund])).r;
const bStudy = (await one(
  `insert into public.reserve_studies
     (association_id, study_type, study_date, prepared_by)
   values ($1, 'traditional', '2025-05-01', 'B Reserve Co') returning id`,
  [assocB])).id;
await q(`insert into public.reserve_components
   (study_id, association_id, fund_id, name, replacement_cost, required_balance)
   values ($1, $2, $3, 'Roof', 50000, 5000)`, [bStudy, assocB, bResFund]);
const bVote = (await one(
  `insert into public.votes (association_id, question, options, created_by_user_id)
   values ($1, 'Adopt the budget?', '["Yes","No"]'::jsonb, $2) returning id`,
  [assocB, B])).id;
await q(`update public.votes set status = 'open' where id = $1`, [bVote]);
await asUser(G);
await q(`select public.cast_ballot($1, $2, 'Yes')`, [bVote, bUnit]);
await asUser(B);
await q(`select public.generate_treasurer_packet($1, 'handover_packet')`, [assocB]);
check('B\'s association is lived-in: dues paid, expense posted, ballot cast, packet generated',
  (await unitBalance(bUnit)) === '0.00' && !!bExpense.expense_id,
  `unit balance=${await unitBalance(bUnit)}`);

// Guards.
await expectRefused('closing with the wrong confirmation name is refused',
  /confirmation does not match/,
  () => q(`select public.close_association($1, 'Some Other Name, Inc.')`, [assocB]));
await asUser(A);
await expectRefused('a board member of ANOTHER association cannot close this one',
  /only a board member/,
  () => q(`select public.close_association($1, 'B Palms Condominium Association, Inc.')`,
    [assocB]));
await asUser(B);
const bStillThere = await q(
  `select id from public.associations where id = $1`, [assocB]);
check('the refused closes deleted nothing', bStillThere.length === 1,
  `rows=${bStillThere.length}`);

// The flag alone is not a master key: an API-role caller who sets it
// by hand still has no DELETE grant on associations.
await asUser(A);
await db.exec(`select set_config('duesledger.closing_association', '${SEED_ASSOC}', false);`);
await q(`delete from public.associations where id = $1`, [SEED_ASSOC]);
await db.exec(`select set_config('duesledger.closing_association', '', false);`);
const survived = await one(
  `select (select count(*)::int from public.associations where id = $1) as assoc,
          (select count(*)::int from public.units where association_id = $1) as units`,
  [SEED_ASSOC]);
check('setting the closing flag by hand deletes nothing (no DELETE policy lets a row through)',
  survived.assoc === 1 && survived.units === 32,
  JSON.stringify(survived));

// A raw delete of a lived-in association is still refused for everyone.
await asSuper();
await expectRefused('a raw delete of the seed association is still refused (safeguards armed)',
  /immutable|system funds|board member|foreign key|restrict/i,
  () => q(`delete from public.associations where id = $1`, [SEED_ASSOC]));

const seedUnitsBefore = (await one(
  `select count(*)::int as n from public.units where association_id = $1`,
  [SEED_ASSOC])).n;
await asUser(B);
const closed = (await one(
  `select public.close_association($1, 'B Palms Condominium Association, Inc.') as r`,
  [assocB])).r;
// B's books at close: dues posted +$150 op / +$50 res, the $200 check
// took -$150 / -$50 back out, and the $25 expense left operating at
// -$25 with reserve at $0.
check('the close succeeds for the sole board admin with the exact legal name',
  closed.closed === true && closed.unit_count === 1 &&
    Number(closed.operating_balance) === -25 && Number(closed.reserve_balance) === 0,
  JSON.stringify({
    closed: closed.closed, units: closed.unit_count,
    op: closed.operating_balance, res: closed.reserve_balance,
  }));
check('the close returns the final handover export, frozen from the live books',
  !!closed.export && closed.export.association.legal_name ===
    'B Palms Condominium Association, Inc.' &&
    closed.export.fund_totals.all === -25,
  `export totals=${JSON.stringify(closed.export?.fund_totals)}`);

await asSuper();
const leftovers = await one(
  `select
     (select count(*)::int from public.associations where id = $1) as assoc,
     (select count(*)::int from public.units where association_id = $1) as units,
     (select count(*)::int from public.funds where association_id = $1) as funds,
     (select count(*)::int from public.memberships where association_id = $1) as memberships,
     (select count(*)::int from public.ledger_entries where association_id = $1) as ledger,
     (select count(*)::int from public.payments where association_id = $1) as payments,
     (select count(*)::int from public.ballots where association_id = $1) as ballots,
     (select count(*)::int from public.expenses where association_id = $1) as expenses,
     (select count(*)::int from public.audit_log where association_id = $1) as audit,
     (select count(*)::int from public.profiles where id = $2) as closer_profile`,
  [assocB, B]);
check('after the close: every child row is gone, the closer\'s own login survives',
  leftovers.assoc === 0 && leftovers.units === 0 && leftovers.funds === 0 &&
    leftovers.memberships === 0 && leftovers.ledger === 0 &&
    leftovers.payments === 0 && leftovers.ballots === 0 &&
    leftovers.expenses === 0 && leftovers.audit === 0 &&
    leftovers.closer_profile === 1,
  JSON.stringify(leftovers));
const seedUnitsAfter = (await one(
  `select count(*)::int as n from public.units where association_id = $1`,
  [SEED_ASSOC])).n;
check('the other association is untouched by the close',
  seedUnitsAfter === seedUnitsBefore && seedUnitsAfter === 32,
  `units before=${seedUnitsBefore} after=${seedUnitsAfter}`);

await asUser(B);
const tomb = await q(
  `select legal_name, unit_count,
          operating_balance::text as op, reserve_balance::text as res
     from public.association_closures where association_id = $1`, [assocB]);
check('the tombstone records what was closed, by whom, and the final balances',
  tomb.length === 1 && tomb[0].unit_count === 1 &&
    tomb[0].op === '-25.00' && tomb[0].res === '0.00',
  JSON.stringify(tomb));
await asUser(A);
const tombA = await q(
  `select id from public.association_closures where association_id = $1`, [assocB]);
check('the tombstone is visible only to the person who closed it',
  tombA.length === 0, `rows=${tombA.length}`);

// The safeguards the close machinery amended still guard living data.
await asUser(A);
await expectRefused('the last board member of a living association still cannot be removed',
  /must keep at least one board member/,
  () => q(`delete from public.memberships
            where association_id = $1 and user_id = $2`, [SEED_ASSOC, A]));
await asService();
await expectRefused('the ledger is still immutable for updates, even for the service role',
  /immutable/,
  () => q(`update public.ledger_entries set amount = 0
            where association_id = $1`, [SEED_ASSOC]));

// ---------------------------------------------------------------- summary -
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('FAILURES:');
  for (const f of failed) console.log(` - ${f.name}: ${f.evidence}`);
  process.exit(1);
}
