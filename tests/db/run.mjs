// DuesLedger Phase 1 database-rule proof — runs the REAL migrations
// (../../supabase/migrations, unmodified) + seed.sql against an embedded
// WASM Postgres (PGlite). No Supabase project, no network, $0.
//
// The only stub is what Supabase itself provides in production:
//   * auth schema + auth.users table (profiles FK + signup trigger target)
//   * auth.uid() reading a session setting (Supabase reads the JWT claim)
//   * roles anon / authenticated / service_role (service_role bypasses RLS)
//   * Supabase-style default privileges (new public tables granted to the
//     API roles; RLS is what gates rows) — this makes the harness at least
//     as permissive as production, so a pass here is not a grant artifact.
//
// Run:  npm install && npm test     (from this directory)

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

// Expect fn() to throw with a message matching `pattern`.
async function expectRefused(name, pattern, fn) {
  try {
    await fn();
    record(name, false, 'NOT refused — statement succeeded');
  } catch (e) {
    const msg = String(e.message || e).split('\n')[0];
    record(name, pattern.test(msg), `refused: "${msg}"`);
  }
}

// Act as a Supabase API caller: role + auth.uid() identity.
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; // treasurer, seed assoc
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; // treasurer, own assoc
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; // second board / owner-role
const SEED_ASSOC = '11111111-1111-4111-8111-111111111111';
const SEED_OP_FUND = '22222222-2222-4222-8222-222222222222';
const SEED_RES_FUND = '33333333-3333-4333-8333-333333333333';

async function asUser(uid) {
  await db.exec(`reset role; set role authenticated;
    select set_config('duesledger.test_uid', '${uid}', false);`);
}
async function asAnon() {
  await db.exec(`reset role; set role anon;
    select set_config('duesledger.test_uid', '', false);`);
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
  -- Supabase default privileges for objects created in public by postgres:
  alter default privileges in schema public
    grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public
    grant all on sequences to anon, authenticated, service_role;
`);

// ------------------------------------------------------- 1. migrations ----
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
const phase1MigrationFiles = [
  '20261218000001_foundation.sql',
  '20261218000002_roster_funds.sql',
  '20261218000003_ledger.sql',
  '20261218000004_imports.sql',
  '20261218000005_rls.sql',
  '20261218000006_functions.sql',
];
check('all 6 Phase 1 migrations present',
  phase1MigrationFiles.every((f) => migrationFiles.includes(f)),
  `${migrationFiles.length} migration files total: ${migrationFiles.join(', ')}`);

try {
  await db.exec(readFileSync(join(supabaseDir, 'seed.sql'), 'utf8'));
  record('seed.sql applies', true, 'applied cleanly');
} catch (e) {
  record('seed.sql applies', false, String(e.message || e));
}

const seedCounts = await one(`
  select (select count(*)::int from public.units where association_id = $1) as units,
         (select count(*)::int from public.owners where association_id = $1) as owners,
         (select unit_count from public.associations where id = $1) as unit_count`,
  [SEED_ASSOC]);
check('seed roster: 32 units / 32 owners / unit_count synced',
  seedCounts.units === 32 && seedCounts.owners === 32 && seedCounts.unit_count === 32,
  JSON.stringify(seedCounts));

async function fundBalance(fundId) {
  const r = await one(
    'select balance::text as b from public.fund_balances where fund_id = $1', [fundId]);
  return r ? r.b : null;
}
check('seed fund balances: operating 12840.00, reserve 38250.00',
  (await fundBalance(SEED_OP_FUND)) === '12840.00' &&
  (await fundBalance(SEED_RES_FUND)) === '38250.00',
  `operating=${await fundBalance(SEED_OP_FUND)} reserve=${await fundBalance(SEED_RES_FUND)}`);

// Users sign up (auth trigger should mirror them into profiles).
await q(`insert into auth.users (id, email, raw_user_meta_data) values
  ($1, 'a@example.com', '{"full_name":"User A"}'),
  ($2, 'b@example.com', '{"full_name":"User B"}'),
  ($3, 'c@example.com', '{"full_name":"User C"}')`, [A, B, C]);
const profiles = await q('select email::text as email from public.profiles order by email');
check('signup trigger creates profiles', profiles.length === 3,
  profiles.map((p) => p.email).join(', '));

// A is treasurer of the seed association (what link-sample-user.sql does).
await q(`insert into public.memberships
  (association_id, user_id, role, is_primary_contact, accepted_at, portal_login_status)
  values ($1, $2, 'treasurer', true, now(), 'active')`, [SEED_ASSOC, A]);

// ------------------------------------------- 6. create_association RPC ----
await asUser(B);
const assocB = (await one(
  `select public.create_association('B Condos Inc', 'B Condos', 'condo',
     '1 B Way', 'Tampa', 'FL', '33602', 1) as id`)).id;
const bParts = await one(`
  select (select count(*)::int from public.associations where id = $1) as assoc,
         (select role::text from public.memberships
            where association_id = $1 and user_id = $2) as role,
         (select count(*)::int from public.funds
            where association_id = $1 and is_system) as system_funds`,
  [assocB, B]);
check('create_association: association + treasurer membership + 2 system funds',
  bParts.assoc === 1 && bParts.role === 'treasurer' && bParts.system_funds === 2,
  `assoc=${assocB} ${JSON.stringify(bParts)}`);
const opFundB = (await one(
  `select id from public.funds where association_id = $1 and fund_type = 'operating'`,
  [assocB])).id;

// Atomicity / refusal: blank legal name creates nothing.
await asSuper();
const assocBefore = (await one('select count(*)::int as n from public.associations')).n;
await asUser(C);
await expectRefused('create_association refuses blank legal name',
  /legal_name is required/,
  () => q(`select public.create_association('  ', 'Nope')`));
await asSuper();
const assocAfter = (await one('select count(*)::int as n from public.associations')).n;
check('failed create_association left nothing behind (atomic)',
  assocBefore === assocAfter, `associations before=${assocBefore} after=${assocAfter}`);

await asAnon();
await expectRefused('create_association refuses unauthenticated caller',
  /not authenticated/,
  () => q(`select public.create_association('Anon Inc', 'Anon')`));

// B stocks their own association through the API policies (board writes).
await asUser(B);
const unitB = (await one(
  `insert into public.units (association_id, unit_label) values ($1, 'Unit B1')
   returning id`, [assocB])).id;
await q(`insert into public.owners (association_id, unit_id, display_name, email)
         values ($1, $2, 'Bee Owner', 'bee.owner@example.com')`, [assocB, unitB]);
await q(`insert into public.ledger_entries
  (association_id, fund_id, unit_id, entry_type, amount, memo, created_by_user_id)
  values ($1, $2, $3, 'opening_balance', 500.00, 'B opening', $4)`,
  [assocB, opFundB, unitB, B]);
check('board member can write own unit/owner/ledger via RLS policies', true,
  `unit=${unitB}`);

// ------------------------------------- 2. never-zero-board-admins ---------
await asUser(A);
await expectRefused('deleting the last board member is refused',
  /must keep at least one board member/,
  () => q(`delete from public.memberships
           where association_id = $1 and user_id = $2`, [SEED_ASSOC, A]));
await expectRefused('demoting the last board member to owner is refused',
  /must keep at least one board member/,
  () => q(`update public.memberships set role = 'owner'
           where association_id = $1 and user_id = $2`, [SEED_ASSOC, A]));

// With a second board member present, demotion/removal works again.
await q(`insert into public.memberships (association_id, user_id, role, portal_login_status)
         values ($1, $2, 'secretary', 'active')`, [SEED_ASSOC, C]);
await q(`update public.memberships set role = 'owner'
         where association_id = $1 and user_id = $2`, [SEED_ASSOC, C]);
await q(`update public.memberships set role = 'secretary'
         where association_id = $1 and user_id = $2`, [SEED_ASSOC, C]);
await q(`delete from public.memberships
         where association_id = $1 and user_id = $2`, [SEED_ASSOC, C]);
await asSuper();
const boardLeft = (await one(
  `select count(*)::int as n from public.memberships
   where association_id = $1 and public.is_board_role(role)`, [SEED_ASSOC])).n;
check('with 2 board members, demote/promote/remove all allowed; 1 remains',
  boardLeft === 1, `board members left=${boardLeft}`);

// ------------------------------------------- 3. immutable ledger ----------
const seedEntry = (await one(
  `select id from public.ledger_entries
   where association_id = $1 and fund_id = $2`, [SEED_ASSOC, SEED_OP_FUND])).id;

await asSuper();
await expectRefused('ledger UPDATE refused (superuser/postgres)',
  /ledger_entries are immutable/,
  () => q(`update public.ledger_entries set amount = 1 where id = $1`, [seedEntry]));
await expectRefused('ledger DELETE refused (superuser/postgres)',
  /ledger_entries are immutable/,
  () => q(`delete from public.ledger_entries where id = $1`, [seedEntry]));

await asService();
await expectRefused('ledger UPDATE refused (service_role, bypasses RLS)',
  /ledger_entries are immutable/,
  () => q(`update public.ledger_entries set amount = 1 where id = $1`, [seedEntry]));
await expectRefused('ledger DELETE refused (service_role, bypasses RLS)',
  /ledger_entries are immutable/,
  () => q(`delete from public.ledger_entries where id = $1`, [seedEntry]));

await asUser(A);
await expectRefused('ledger UPDATE refused (authenticated treasurer)',
  /permission denied|immutable/,
  () => q(`update public.ledger_entries set amount = 1 where id = $1`, [seedEntry]));
await expectRefused('ledger DELETE refused (authenticated treasurer)',
  /permission denied|immutable/,
  () => q(`delete from public.ledger_entries where id = $1`, [seedEntry]));

// Correction path: charge + reversal nets to zero; balances hold.
const unit1 = (await one(
  `select id from public.units where association_id = $1 and unit_label = 'Unit 1'`,
  [SEED_ASSOC])).id;
const charge = (await one(
  `insert into public.ledger_entries
     (association_id, fund_id, unit_id, entry_type, amount, memo, created_by_user_id)
   values ($1, $2, $3, 'dues_charge', 250.00, 'Jan dues', $4) returning id`,
  [SEED_ASSOC, SEED_OP_FUND, unit1, A])).id;
check('operating balance after +250 charge = 13090.00',
  (await fundBalance(SEED_OP_FUND)) === '13090.00',
  `operating=${await fundBalance(SEED_OP_FUND)}`);
const reversal = (await one(
  `insert into public.ledger_entries
     (association_id, fund_id, unit_id, entry_type, amount, memo,
      reverses_entry_id, created_by_user_id)
   values ($1, $2, $3, 'reversal', -250.00, 'Reverses Jan dues (posted in error)',
           $4, $5) returning id`,
  [SEED_ASSOC, SEED_OP_FUND, unit1, charge, A])).id;
const unit1Bal = (await one(
  'select balance::text as b from public.unit_balances where unit_id = $1', [unit1])).b;
check('reversal entry works; operating back to 12840.00, unit balance 0.00',
  (await fundBalance(SEED_OP_FUND)) === '12840.00' && unit1Bal === '0.00',
  `operating=${await fundBalance(SEED_OP_FUND)} unit1=${unit1Bal}`);

await expectRefused('a reversal cannot reverse another reversal',
  /cannot reverse another reversal/,
  () => q(`insert into public.ledger_entries
    (association_id, fund_id, unit_id, entry_type, amount, reverses_entry_id, created_by_user_id)
    values ($1, $2, $3, 'reversal', 250.00, $4, $5)`,
    [SEED_ASSOC, SEED_OP_FUND, unit1, reversal, A]));
await expectRefused('reversal into a different fund is refused',
  /same association and fund/,
  () => q(`insert into public.ledger_entries
    (association_id, fund_id, entry_type, amount, reverses_entry_id, created_by_user_id)
    values ($1, $2, 'reversal', -12840.00, $3, $4)`,
    [SEED_ASSOC, SEED_RES_FUND, seedEntry, A]));
await expectRefused('ledger entry naming another association\'s fund is refused',
  /fund must belong to the entry association|row-level security/,
  () => q(`insert into public.ledger_entries
    (association_id, fund_id, entry_type, amount, created_by_user_id)
    values ($1, $2, 'adjustment', 10.00, $3)`,
    [SEED_ASSOC, opFundB, A]));

// ------------------------------------------------- 4. RLS isolation -------
async function visibleCounts(label) {
  const tables = ['associations', 'memberships', 'units', 'owners',
    'ledger_entries', 'funds', 'fund_balances', 'profiles'];
  const out = {};
  for (const t of tables) {
    try {
      out[t] = (await one(`select count(*)::int as n from public.${t}`)).n;
    } catch (e) {
      out[t] = `ERR:${String(e.message).split('\n')[0]}`;
    }
  }
  console.log(`      [${label}] ` +
    Object.entries(out).map(([k, v]) => `${k}=${v}`).join(' '));
  return out;
}

await asUser(A);
const aSees = await visibleCounts('A (seed treasurer)');
const aSeesB = await one(`
  select (select count(*)::int from public.associations where id = $1) as assoc,
         (select count(*)::int from public.units where association_id = $1) as units,
         (select count(*)::int from public.owners where association_id = $1) as owners,
         (select count(*)::int from public.ledger_entries where association_id = $1) as ledger,
         (select count(*)::int from public.memberships where association_id = $1) as members,
         (select count(*)::int from public.fund_balances where association_id = $1) as balances,
         (select count(*)::int from public.profiles where id = $2) as b_profile`,
  [assocB, B]);
check('A cannot read any of B\'s association/roster/ledger/profile rows',
  Object.values(aSeesB).every((v) => v === 0), JSON.stringify(aSeesB));
check('A sees exactly own association and its 32 units',
  aSees.associations === 1 && aSees.units === 32, JSON.stringify(aSees));

await expectRefused('A cannot insert a unit into B\'s association',
  /row-level security/,
  () => q(`insert into public.units (association_id, unit_label)
           values ($1, 'Sneaky')`, [assocB]));
// B's association + B's fund. The scope trigger runs as the caller, so RLS
// hides B's fund from it and it refuses first; either layer refusing is a
// pass here (pure RLS refusal on ledger insert is proven by owner-role C).
await expectRefused('A cannot post a ledger entry into B\'s association',
  /row-level security|fund must belong/,
  () => q(`insert into public.ledger_entries
    (association_id, fund_id, entry_type, amount, created_by_user_id)
    values ($1, $2, 'adjustment', 10.00, $3)`, [assocB, opFundB, A]));
const aUpdB = await q(
  `update public.associations set display_name = 'Hacked'
   where id = $1 returning id`, [assocB]);
check('A updating B\'s association affects 0 rows', aUpdB.length === 0,
  `rows returned=${aUpdB.length}`);

await asUser(B);
const bSees = await visibleCounts('B (own treasurer)');
const bSeesSeed = await one(`
  select (select count(*)::int from public.associations where id = $1) as assoc,
         (select count(*)::int from public.units where association_id = $1) as units,
         (select count(*)::int from public.owners where association_id = $1) as owners,
         (select count(*)::int from public.ledger_entries where association_id = $1) as ledger`,
  [SEED_ASSOC]);
check('B cannot read any seed-association rows',
  Object.values(bSeesSeed).every((v) => v === 0), JSON.stringify(bSeesSeed));
check('B sees exactly own association and its 1 unit',
  bSees.associations === 1 && bSees.units === 1, JSON.stringify(bSees));

await asAnon();
const anonSees = await visibleCounts('anon');
check('anon reads nothing from any table',
  Object.values(anonSees).every((v) => v === 0 || String(v).startsWith('ERR')),
  JSON.stringify(anonSees));

// Owner-role (non-board) member: roster PII and ledger stay scoped.
await asSuper();
await q(`insert into public.memberships (association_id, user_id, role, portal_login_status)
         values ($1, $2, 'owner', 'active')`, [SEED_ASSOC, C]);
await q(`update public.owners set portal_user_id = $1
         where association_id = $2 and unit_id = $3`, [C, SEED_ASSOC, unit1]);
await asUser(C);
const cSees = await visibleCounts('C (owner-role member of seed)');
check('owner-role member sees only own owner row (1 of 32), own unit ledger only',
  cSees.owners === 1 && cSees.ledger_entries === 2,
  `owners=${cSees.owners} ledger=${cSees.ledger_entries} (charge+reversal on own unit)`);
await expectRefused('owner-role member cannot post ledger entries',
  /row-level security/,
  () => q(`insert into public.ledger_entries
    (association_id, fund_id, unit_id, entry_type, amount, created_by_user_id)
    values ($1, $2, $3, 'payment', -250.00, $4)`,
    [SEED_ASSOC, SEED_OP_FUND, unit1, C]));

// ------------------------------------------- 5. import sign-off gate ------
await asUser(A);
const batch = (await one(
  `insert into public.import_batches
     (association_id, source, file_name, total_rows, error_rows, created_by_user_id)
   values ($1, 'csv', 'roster.csv', 2, 0, $2) returning id, status::text as status`,
  [SEED_ASSOC, A]));
await q(`insert into public.import_rows
  (batch_id, row_number, unit_label, owner_name, email, opening_balance)
  values ($1, 1, 'Unit 101', 'New Owner One', 'one@example.com', 300.00),
         ($1, 2, 'Unit 102', 'New Owner Two', 'two@example.com', 0.00)`, [batch.id]);
const stagedUnits = (await one(
  `select count(*)::int as n from public.units
   where association_id = $1 and unit_label in ('Unit 101', 'Unit 102')`,
  [SEED_ASSOC])).n;
check('staged import rows create no units before commit',
  batch.status === 'in_review' && stagedUnits === 0,
  `status=${batch.status} units present=${stagedUnits}`);

await expectRefused('commit_import_batch refuses an unsigned (in_review) batch',
  /must be signed off/,
  () => q('select public.commit_import_batch($1)', [batch.id]));
await expectRefused('direct status jump in_review -> committed is refused',
  /invalid import batch transition/,
  () => q(`update public.import_batches
           set status = 'committed', committed_at = now() where id = $1`, [batch.id]));
await expectRefused('sign-off without signer/timestamp is refused',
  /sign-off requires/,
  () => q(`update public.import_batches set status = 'signed_off' where id = $1`,
    [batch.id]));

await q(`update public.import_batches
         set status = 'signed_off', treasurer_signoff_at = now(),
             signed_off_by_user_id = $2
         where id = $1`, [batch.id, A]);
await expectRefused('direct status update signed_off -> committed is refused (RPC only)',
  /only be committed via commit_import_batch/,
  () => q(`update public.import_batches
           set status = 'committed', committed_at = now() where id = $1`, [batch.id]));

await asUser(B);
await expectRefused('non-board member of another association cannot commit the batch',
  /only a board member/,
  () => q('select public.commit_import_batch($1)', [batch.id]));

await asUser(A);
const commitResult = (await one(
  'select public.commit_import_batch($1) as r', [batch.id])).r;
const afterCommit = await one(`
  select (select status::text from public.import_batches where id = $1) as status,
         (select count(*)::int from public.units
            where association_id = $2 and unit_label in ('Unit 101', 'Unit 102')) as units,
         (select count(*)::int from public.owners o
            join public.units u on u.id = o.unit_id
            where u.unit_label in ('Unit 101', 'Unit 102')) as owners`,
  [batch.id, SEED_ASSOC]);
check('signed-off batch commits: 2 units, 2 owners, 1 opening balance, status committed',
  commitResult.units_created === 2 && commitResult.owners_created === 2 &&
  commitResult.opening_balances_posted === 1 && afterCommit.status === 'committed' &&
  afterCommit.units === 2 && afterCommit.owners === 2,
  `rpc=${JSON.stringify(commitResult)} ${JSON.stringify(afterCommit)}`);
check('operating balance after import opening balance = 13140.00 (12840 + 300)',
  (await fundBalance(SEED_OP_FUND)) === '13140.00',
  `operating=${await fundBalance(SEED_OP_FUND)} reserve=${await fundBalance(SEED_RES_FUND)}`);

await expectRefused('re-committing a committed batch is refused',
  /must be signed off/,
  () => q('select public.commit_import_batch($1)', [batch.id]));

// Error-row batch: signed off but still refused, nothing created.
const badBatch = (await one(
  `insert into public.import_batches
     (association_id, source, file_name, total_rows, error_rows, created_by_user_id)
   values ($1, 'csv', 'bad.csv', 1, 1, $2) returning id`, [SEED_ASSOC, A])).id;
await q(`insert into public.import_rows
  (batch_id, row_number, unit_label, owner_name, opening_balance, errors)
  values ($1, 1, 'Unit 201', 'Bad Row', 50.00, '["missing email"]'::jsonb)`, [badBatch]);
await q(`update public.import_batches
         set status = 'signed_off', treasurer_signoff_at = now(),
             signed_off_by_user_id = $2
         where id = $1`, [badBatch, A]);
await expectRefused('commit_import_batch refuses a signed-off batch with error rows',
  /error rows/,
  () => q('select public.commit_import_batch($1)', [badBatch]));
const badUnits = (await one(
  `select count(*)::int as n from public.units
   where association_id = $1 and unit_label = 'Unit 201'`, [SEED_ASSOC])).n;
check('error batch created no units', badUnits === 0, `Unit 201 count=${badUnits}`);

// Observation (not a gate): hard-deleting an association is blocked by the
// same triggers (ledger immutability / system-fund protection / last board
// admin). Books are cancel-don't-delete by design; recorded, not fixed.
await asSuper();
try {
  await q('delete from public.associations where id = $1', [assocB]);
  record('observation: association hard-delete', true,
    'delete SUCCEEDED — cascade removed memberships/funds/ledger');
} catch (e) {
  record('observation: association hard-delete', true,
    `blocked by design: "${String(e.message).split('\n')[0]}"`);
}

// ---------------------------------------------------------------- done ----
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed` +
  (failed.length ? ` — FAILED: ${failed.map((f) => f.name).join('; ')}` : ''));
await db.close();
process.exit(failed.length ? 1 : 0);
