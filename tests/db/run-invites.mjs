// DuesLedger Invite owners (Dec 20, 2026) database-rule proof —
// runs the REAL migrations + seed.sql against an embedded WASM
// Postgres (PGlite), then exercises what migration 28 added, at the
// layer that cannot be argued with:
//
//   * the bulk invite queues exactly the qualifying set — current
//     owners with an email who are not paper-only, have not signed
//     in, and have not been invited — and nobody else: the claimed
//     owner, the paper-only owner, the no-email owner, the
//     already-invited owner, and the former owner all get nothing;
//   * the returned counts sort every current owner into exactly one
//     bucket, in the numbers the UI words its confirmation from;
//   * invited_at is stamped on exactly the invited owners, and the
//     stamp is the never-twice gate: a second bulk run queues zero;
//   * the queued email is the real invitation: the association's
//     name, the sign-in URL, the owner's OWN email address in the
//     instructions, their unit, and the check-payer line;
//   * the per-owner resend queues exactly one more, moves the
//     stamp, and refuses — in plain words — the claimed, the
//     paper-only, the email-less, and the former owner;
//   * both doors are board-only, and another association's owners
//     are never touched.
//
// No Supabase project, no network, $0.
// Run:  npm run test:invites     (from this directory)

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

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; // board (creates the assoc)
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; // a claimed owner's login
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
check('invites migrations present (29 total)',
  migrationFiles.length === 29 &&
    migrationFiles.includes('20261220000028_owner_invites.sql') &&
    migrationFiles.includes('20261220000029_invite_email_www.sql'),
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
  ($2, 'three@example.com', '{"full_name":"Unit Three Owner"}'),
  ($3, 'stranger@example.com', '{"full_name":"Stranger"}')`,
  [A, C, F]);

// A founds the test association (creator = founding treasurer).
await asUser(A);
const ASSOC = (await one(
  `select public.create_association('Invite Palms Condominium Association, Inc.', 'Invite Palms', 'condo',
     '7 Invite Way', 'Sarasota', 'FL', '34236', 1) as id`)).id;
await asSuper();

// Seven units, seven owners — one per bucket the bulk invite sorts by.
async function addUnit(label) {
  return (await one(
    `insert into public.units (association_id, unit_label) values ($1, $2) returning id`,
    [ASSOC, label])).id;
}
async function addOwner(unitId, name, email, extra = {}) {
  const row = await one(
    `insert into public.owners
       (association_id, unit_id, display_name, email, paper_only,
        portal_user_id, invited_at, ownership_start, ownership_end)
     values ($1, $2, $3, $4, $5, $6, $7, '2025-06-01', $8) returning *`,
    [ASSOC, unitId, name, email,
     extra.paperOnly ?? false,
     extra.portalUserId ?? null,
     extra.invitedAt ?? null,
     extra.ownershipEnd ?? null]);
  return row;
}
const PRESET_STAMP = '2026-12-19T10:00:00Z';
const o1 = await addOwner(await addUnit('Unit 1'), 'Olivia One', 'one@example.com');
const o2 = await addOwner(await addUnit('Unit 2'), 'Owen Two', 'two@example.com');
const o3 = await addOwner(await addUnit('Unit 3'), 'Omar Three', 'three@example.com', { portalUserId: C });
const o4 = await addOwner(await addUnit('Unit 4'), 'Opal Four', 'four@example.com', { paperOnly: true });
const o5 = await addOwner(await addUnit('Unit 5'), 'Oscar Five', null);
const o6 = await addOwner(await addUnit('Unit 6'), 'Olive Six', 'six@example.com', { invitedAt: PRESET_STAMP });
const o7 = await addOwner(await addUnit('Unit 7'), 'Otto Seven', 'seven@example.com', { ownershipEnd: '2026-12-01' });

async function inviteRows() {
  return await q(
    `select * from public.email_outbox
      where association_id = $1 and kind = 'owner_invite'
      order by created_at, recipient_email`, [ASSOC]);
}
async function ownerStamp(ownerId) {
  return (await one(`select invited_at from public.owners where id = $1`, [ownerId])).invited_at;
}

// ------------------------------------------------------- schema facts ---
await asService();
const colCheck = await one(
  `select count(*)::int as n from information_schema.columns
    where table_schema = 'public' and table_name = 'owners'
      and column_name = 'invited_at' and data_type = 'timestamp with time zone'`);
check('owners.invited_at exists as a nullable timestamptz',
  colCheck.n === 1, 'one column, timestamp with time zone');
const seedStamps = await one(
  `select count(*)::int as n from public.owners
    where association_id = $1 and invited_at is not null`, [SEED_ASSOC]);
check('nobody starts out invited (every seed owner stamp is null)',
  seedStamps.n === 0, `${seedStamps.n} stamped`);
await asSuper();

// ------------------------------------------------------- board only -----
await asUser(C);
await expectRefused(
  'an owner (not a board member) cannot run the bulk invite',
  /only a board member/,
  () => one(`select public.invite_owners($1) as r`, [ASSOC]));
await asUser(F);
await expectRefused(
  'a stranger cannot run the bulk invite',
  /only a board member/,
  () => one(`select public.invite_owners($1) as r`, [ASSOC]));

// --------------------------------------------------------- bulk run -----
await asUser(A);
const counts = (await one(`select public.invite_owners($1) as r`, [ASSOC])).r;
check('the bulk invite reports the counted buckets',
  counts.invited === 2 && counts.no_email === 1 &&
    counts.paper_only === 1 && counts.already_invited === 1 &&
    counts.claimed === 1,
  JSON.stringify(counts));

await asService();
const rows = await inviteRows();
check('exactly the two qualifying owners are queued an invite',
  rows.length === 2 &&
    rows.map((r) => r.recipient_email).join(',') === 'one@example.com,two@example.com' &&
    rows.every((r) => r.status === 'queued'),
  `${rows.length} row(s): ${rows.map((r) => r.recipient_email).join(', ')}`);

const row1 = rows.find((r) => r.recipient_email === 'one@example.com');
check('the invite names the association, the sign-in URL, and the owner\u2019s OWN email in the instructions',
  row1.subject === "Your board uses DuesLedger — here's how to see and pay your dues" &&
    row1.body.includes('Invite Palms') &&
    row1.body.includes('https://www.duesledger.com') &&
    row1.body.includes('sign in with this email address: one@example.com') &&
    row1.body.includes('Unit 1') &&
    row1.body.includes(`/a/${ASSOC}/pay`) &&
    row1.body.includes('keep paying by check'),
  `subject + body carry assoc, URL, own email, unit, pay link, check line`);

check('invited_at is stamped on exactly the invited owners',
  (await ownerStamp(o1.id)) !== null &&
    (await ownerStamp(o2.id)) !== null &&
    (await ownerStamp(o3.id)) === null &&
    (await ownerStamp(o4.id)) === null &&
    (await ownerStamp(o5.id)) === null &&
    (await ownerStamp(o7.id)) === null,
  'o1 + o2 stamped; claimed, paper, no-email, and former owners untouched');
check('the already-invited owner\u2019s stamp did not move',
  new Date(await ownerStamp(o6.id)).toISOString() ===
    new Date(PRESET_STAMP).toISOString(),
  `still ${PRESET_STAMP}`);
await asSuper();

// ------------------------------------------------- second run: zero -----
await asUser(A);
const counts2 = (await one(`select public.invite_owners($1) as r`, [ASSOC])).r;
check('a second bulk run invites zero — the stamp is the never-twice gate',
  counts2.invited === 0 && counts2.already_invited === 3 &&
    counts2.no_email === 1 && counts2.paper_only === 1 &&
    counts2.claimed === 1,
  JSON.stringify(counts2));
await asService();
check('the outbox still holds exactly the first two invites',
  (await inviteRows()).length === 2, 'no duplicates queued');
await asSuper();

// ------------------------------------------------------------ resend ----
await asUser(A);
const resentId = (await one(
  `select public.resend_owner_invite($1) as id`, [o6.id])).id;
check('the resend returns the queued email\u2019s id', !!resentId, `${resentId}`);
await asService();
const rowsAfter = await inviteRows();
const resentRow = rowsAfter.find((r) => r.id === resentId);
check('the resend queues exactly one more invite, to that owner',
  rowsAfter.length === 3 &&
    resentRow?.recipient_email === 'six@example.com' &&
    resentRow?.kind === 'owner_invite',
  `${rowsAfter.length} rows total, new one to ${resentRow?.recipient_email}`);
check('the resend moves the owner\u2019s stamp',
  new Date(await ownerStamp(o6.id)) > new Date(PRESET_STAMP),
  'stamp is newer than the preset');
await asSuper();

await asUser(A);
await expectRefused(
  'resending to a signed-in owner is refused, in plain words',
  /already signed in/,
  () => one(`select public.resend_owner_invite($1) as id`, [o3.id]));
await expectRefused(
  'resending to a paper-only owner is refused, in plain words',
  /paper only/,
  () => one(`select public.resend_owner_invite($1) as id`, [o4.id]));
await expectRefused(
  'resending to an owner with no email is refused, in plain words',
  /no email address on file/,
  () => one(`select public.resend_owner_invite($1) as id`, [o5.id]));
await expectRefused(
  'resending to a former owner is refused, in plain words',
  /no longer owns the unit/,
  () => one(`select public.resend_owner_invite($1) as id`, [o7.id]));
await asUser(C);
await expectRefused(
  'a non-board member cannot resend an invite',
  /only a board member/,
  () => one(`select public.resend_owner_invite($1) as id`, [o1.id]));

// ---------------------------------------------------------- isolation ---
await asService();
const seedTouched = await one(
  `select count(*)::int as n from public.owners
    where association_id = $1 and invited_at is not null`, [SEED_ASSOC]);
const seedRows = await one(
  `select count(*)::int as n from public.email_outbox
    where association_id = $1 and kind = 'owner_invite'`, [SEED_ASSOC]);
check('another association is never touched (no stamps, no emails)',
  seedTouched.n === 0 && seedRows.n === 0,
  `seed assoc: ${seedTouched.n} stamped, ${seedRows.n} invite rows`);
await asSuper();

// ---------------------------------------------------------------- report --
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
  console.log('FAILURES:');
  for (const f of failed) console.log(`  - ${f.name}`);
  process.exit(1);
}
