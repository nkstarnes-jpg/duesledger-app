// DuesLedger Stage 2 ($39/mo platform billing) database-rule proof —
// runs the REAL migrations + seed.sql against an embedded WASM Postgres
// (PGlite), then exercises the billing state machinery:
//   * link_stripe_customer: board-gated, creates the row in 'pilot',
//     idempotent for the same customer, refuses a different customer
//     (the link is sticky — a subscription can never be re-pointed),
//     refuses owners and non-members;
//   * set_subscription_from_stripe: service_role ONLY (a signed-in
//     board member cannot drive billing state — execute is revoked),
//     unknown subscriptions are a clean no-op verdict, and the status
//     mapping (trialing→pilot, active→active, past_due→past_due,
//     canceled→cancelled, incomplete→no-op) lands on BOTH the
//     subscriptions row and the associations.subscription_status mirror
//     in the same transaction; the founding flag is sticky;
//   * RLS: board members read their own association's billing row;
//     owners, other associations' boards, and strangers read nothing;
//     nobody writes the table directly.
// The Stripe API calls themselves (Checkout, portal, webhook signature
// verification) are covered by tsc/build and the live go-live checks —
// this suite proves the database half of the contract.
// No Supabase project, no network, $0.
//
// Run:  npm install && npm run test:stage2     (from this directory)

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
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; // no membership anywhere
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; // owner of Unit 1 (seed)
const F = 'ffffffff-ffff-4fff-8fff-ffffffffffff'; // stranger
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
const billingMigrationFiles = [
  '20261218000019_billing_schema.sql',
  '20261218000020_billing_functions.sql',
  '20261218000021_billing_rls.sql',
];
check('all 3 Stage 2 billing migrations present (29 total with Questions, Invites + Invite www)',
  migrationFiles.length === 29 &&
    billingMigrationFiles.every((f) => migrationFiles.includes(f)),
  `${migrationFiles.length} files`);

try {
  await db.exec(readFileSync(join(supabaseDir, 'seed.sql'), 'utf8'));
  record('seed.sql applies', true, 'applied cleanly');
} catch (e) {
  record('seed.sql applies', false, String(e.message || e));
}

// ---------------------------------------------------------------- setup ---
const unit1 = (await one(
  `select id from public.units where association_id = $1 and unit_label = 'Unit 1'`,
  [SEED_ASSOC])).id;
const owner1 = await one(
  `select id from public.owners where unit_id = $1 and ownership_end is null`,
  [unit1]);

await q(`insert into auth.users (id, email, raw_user_meta_data) values
  ($1, 'a@example.com', '{"full_name":"User A"}'),
  ($2, 'b@example.com', '{"full_name":"User B"}'),
  ($3, 'c@example.com', '{"full_name":"User C"}'),
  ($4, 'stranger@example.com', '{"full_name":"Stranger"}')`,
  [A, B, C, F]);
await q(`insert into public.memberships
  (association_id, user_id, role, is_primary_contact, accepted_at, portal_login_status)
  values ($1, $2, 'treasurer', true, now(), 'active')`, [SEED_ASSOC, A]);
await asSuper();
await q(`update public.owners set portal_user_id = $1 where id = $2`, [C, owner1.id]);
await q(`insert into public.memberships (association_id, user_id, role, portal_login_status)
         values ($1, $2, 'owner', 'active')`, [SEED_ASSOC, C]);
await asSuper();

// ------------------------------------------------------- link customer ----
await asUser(A);
const linked = await one(
  `select public.link_stripe_customer($1, 'cus_founders1') as r`,
  [SEED_ASSOC]);
check('treasurer links the platform Stripe customer',
  linked.r.status === 'pilot' && linked.r.stripe_customer_id === 'cus_founders1',
  JSON.stringify(linked.r));

const relinked = await one(
  `select public.link_stripe_customer($1, 'cus_founders1') as r`,
  [SEED_ASSOC]);
check('re-linking the SAME customer is idempotent',
  relinked.r.subscription_id === linked.r.subscription_id,
  `same row ${relinked.r.subscription_id}`);

await expectRefused(
  're-pointing at a DIFFERENT customer is refused (sticky link)',
  /already linked to a different Stripe customer/,
  () => q(`select public.link_stripe_customer($1, 'cus_someone_else')`,
    [SEED_ASSOC]));

await asUser(C);
await expectRefused(
  'an owner cannot link a billing customer',
  /board|member/i,
  () => q(`select public.link_stripe_customer($1, 'cus_owner_try')`,
    [SEED_ASSOC]));

await asUser(B);
await expectRefused(
  'a non-member cannot link a billing customer',
  /board|member/i,
  () => q(`select public.link_stripe_customer($1, 'cus_stranger_try')`,
    [SEED_ASSOC]));

// ------------------------------------------- webhook sync: service only ---
await asUser(A);
await expectRefused(
  'a signed-in board member CANNOT drive billing state (service-only RPC)',
  /permission denied/,
  () => q(`select public.set_subscription_from_stripe(
      'active', 'sub_1', 'cus_founders1', $1, 'monthly', null, null, false)`,
    [SEED_ASSOC]));

async function syncAsService(args) {
  await asService();
  const row = await one(
    `select public.set_subscription_from_stripe(
       $1, $2, $3, $4, $5::public.billing_interval, $6, $7, $8) as r`,
    args);
  await asSuper();
  return row.r;
}
async function subRow() {
  await asSuper();
  return one(
    `select s.status::text as status, s.is_pilot, s.founding_board,
            s.billing_interval::text as billing_interval,
            s.current_period_end, s.trial_end,
            a.subscription_status::text as mirror
     from public.subscriptions s
     join public.associations a on a.id = s.association_id
     where s.association_id = $1`, [SEED_ASSOC]);
}

const unknown = await syncAsService(
  ['active', 'sub_nobody', 'cus_nobody', null, null, null, null, false]);
check('webhook sync for an unknown subscription is a clean no-op',
  unknown.applied === false && unknown.reason === 'unknown_subscription',
  JSON.stringify(unknown));

const trialing = await syncAsService(
  ['trialing', 'sub_1', 'cus_founders1', SEED_ASSOC, 'monthly', null,
   '2027-01-18T00:00:00Z', true]);
let row = await subRow();
check('trialing → pilot on the row AND the associations mirror, founding set',
  trialing.applied === true && row.status === 'pilot' &&
    row.mirror === 'pilot' && row.is_pilot === true &&
    row.founding_board === true && row.trial_end !== null,
  JSON.stringify(row));

const active = await syncAsService(
  ['active', 'sub_1', 'cus_founders1', SEED_ASSOC, 'monthly',
   '2027-02-18T00:00:00Z', null, false]);
row = await subRow();
check('active → active everywhere, pilot flag clears, founding stays sticky',
  active.applied === true && row.status === 'active' &&
    row.mirror === 'active' && row.is_pilot === false &&
    row.founding_board === true && row.current_period_end !== null,
  JSON.stringify(row));

const incomplete = await syncAsService(
  ['incomplete', 'sub_1', 'cus_founders1', SEED_ASSOC, null, null, null, false]);
row = await subRow();
check('incomplete is a no-op verdict — status untouched',
  incomplete.applied === false && row.status === 'active',
  `verdict=${JSON.stringify(incomplete)} status=${row.status}`);

const pastDue = await syncAsService(
  ['past_due', 'sub_1', null, null, null, null, null, false]);
row = await subRow();
check('past_due resolves by subscription id and mirrors',
  pastDue.applied === true && row.status === 'past_due' &&
    row.mirror === 'past_due',
  JSON.stringify(row));

const annual = await syncAsService(
  ['active', 'sub_1', null, null, 'annual', '2028-01-18T00:00:00Z', null, false]);
row = await subRow();
check('annual interval is recorded on recovery to active',
  annual.applied === true && row.billing_interval === 'annual' &&
    row.status === 'active',
  JSON.stringify(row));

const canceled = await syncAsService(
  ['canceled', 'sub_1', null, null, null, null, null, false]);
row = await subRow();
check('canceled → cancelled on the row AND the mirror',
  canceled.applied === true && row.status === 'cancelled' &&
    row.mirror === 'cancelled',
  JSON.stringify(row));

// ------------------------------------------------------------------ RLS ---
await asUser(A);
const boardSees = await q(
  `select id from public.subscriptions where association_id = $1`,
  [SEED_ASSOC]);
check('the board reads its own billing row', boardSees.length === 1,
  `${boardSees.length} rows`);

await asUser(C);
const ownerSees = await q(
  `select id from public.subscriptions where association_id = $1`,
  [SEED_ASSOC]);
check('an owner reads NO billing rows', ownerSees.length === 0,
  `${ownerSees.length} rows`);

await asUser(F);
const strangerSees = await q(`select id from public.subscriptions`);
check('a stranger reads NO billing rows', strangerSees.length === 0,
  `${strangerSees.length} rows`);

await asUser(A);
await expectRefused(
  'direct table writes are refused even for the board (RPC-only)',
  /permission denied|row-level security/,
  () => q(`insert into public.subscriptions (association_id)
           values ('44444444-4444-4444-8444-444444444444')`));

// ---------------------------------------------------------------- summary -
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('FAILURES:');
  for (const f of failed) console.log(` - ${f.name}: ${f.evidence}`);
  process.exit(1);
}
