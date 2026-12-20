// DuesLedger Questions (Dec 19, 2026) database-rule proof — runs the
// REAL migrations + seed.sql against an embedded WASM Postgres
// (PGlite), then exercises what migration 27 added, at the layer
// that cannot be argued with:
//
//   Direction 1 — Ask the board (the five locked rules):
//     * the switch defaults OFF and the RPC refuses while it is off;
//     * an owner asks; the row carries their name + unit; the board
//       notification lands in the email outbox in the same moment;
//     * rule 4: a third open question for the unit is refused, in
//       plain words; the cap frees when the board answers;
//     * rule 1 (RLS): another owner, a stranger, and another
//       association's board all read ZERO of the unit's questions;
//       the owner reads exactly their own; the board reads all;
//     * direct table writes are refused for everyone signed in —
//       the RPCs are the only doors;
//     * rule 2: the board's reply closes the item with who + when;
//       a second reply is refused by the RPC, and the freeze trigger
//       refuses even a service-role edit of the closed record (the
//       one field that may still move is board_read_at);
//     * a former owner (ownership ended) can no longer ask.
//
//   Direction 2 — Ask the owners (Nick's design):
//     * an owner CANNOT send a broadcast — board-only, by RPC;
//     * the board sends one; the outbox fan-out reaches exactly the
//       current owners with an email who are not paper-only;
//     * two units answer; a second answer from a unit is refused in
//       plain words; answering for someone else's unit is refused;
//     * answer privacy (RLS): each owner reads ONLY their own
//       unit's answer; the board reads both, with names; strangers
//       and the other association read none;
//     * closing the question refuses further answers.
//
//   Records: the full export payload carries all three Q&A sections;
//   the email outbox itself is invisible to signed-in users.
//
// No Supabase project, no network, $0.
// Run:  npm run test:questions     (from this directory)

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
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; // board of a second assoc
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; // Unit 1 owner
const D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'; // Unit 2 owner
const E = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'; // Unit 3 owner (becomes former)
const H = '12121212-1212-4121-8121-121212121212'; // Unit 4 owner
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
check('questions migration present (29 total with Invites + Invite www)',
  migrationFiles.length === 29 &&
    migrationFiles.includes('20261219000027_questions.sql'),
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
  ($3, 'c@example.com', '{"full_name":"Unit One Owner"}'),
  ($4, 'd@example.com', '{"full_name":"Unit Two Owner"}'),
  ($5, 'e@example.com', '{"full_name":"Unit Three Owner"}'),
  ($6, 'h@example.com', '{"full_name":"Unit Four Owner"}'),
  ($7, 'stranger@example.com', '{"full_name":"Stranger"}')`,
  [A, B, C, D, E, H, F]);
await q(`insert into public.memberships
  (association_id, user_id, role, is_primary_contact, accepted_at, portal_login_status)
  values ($1, $2, 'treasurer', true, now(), 'active')`, [SEED_ASSOC, A]);

async function unitId(label) {
  return (await one(
    `select id from public.units where association_id = $1 and unit_label = $2`,
    [SEED_ASSOC, label])).id;
}
async function ownerRow(unit) {
  return await one(
    `select * from public.owners where unit_id = $1 and ownership_end is null`,
    [unit]);
}
const unit1 = await unitId('Unit 1');
const unit2 = await unitId('Unit 2');
const unit3 = await unitId('Unit 3');
const unit4 = await unitId('Unit 4');
const owner1 = await ownerRow(unit1);
const owner2 = await ownerRow(unit2);
const owner3 = await ownerRow(unit3);
const owner4 = await ownerRow(unit4);

// Link C/D/E/H to Units 1–4 the Phase 4 way (portal link + owner
// membership), and flag Unit 2's owner paper-only for the outbox
// fan-out check.
await asSuper();
for (const [user, owner] of [[C, owner1], [D, owner2], [E, owner3], [H, owner4]]) {
  await q(`update public.owners set portal_user_id = $1 where id = $2`, [user, owner.id]);
  await q(`insert into public.memberships (association_id, user_id, role, portal_login_status)
           values ($1, $2, 'owner', 'active')`, [SEED_ASSOC, user]);
}
await q(`update public.owners set paper_only = true where id = $1`, [owner2.id]);

// B's own association (cross-association isolation actor).
await asUser(B);
const assocB = (await one(
  `select public.create_association('B Palms Condominium Association, Inc.', 'B Palms', 'condo',
     '9 B Way', 'Tampa', 'FL', '33602', 1) as id`)).id;
await asSuper();

// ------------------------------------------------- rule 5: the switch ---
const assocRow = await one(
  `select questions_enabled from public.associations where id = $1`, [SEED_ASSOC]);
check('associations.questions_enabled exists and defaults to OFF (until email is verified live)',
  assocRow.questions_enabled === false,
  `questions_enabled = ${assocRow.questions_enabled}`);

await asUser(C);
await expectRefused(
  'while the switch is off, an owner question is refused in plain words',
  /turned off/,
  () => one(`select public.ask_board_question($1, $2, 'When is the roof payment due?') as id`,
    [SEED_ASSOC, unit1]));

await asService();
await q(`update public.associations set questions_enabled = true where id = $1`, [SEED_ASSOC]);
await asSuper();

// --------------------------------------------------- direction 1: ask ---
await asUser(C);
const q1 = (await one(
  `select public.ask_board_question($1, $2, 'When is the roof payment due?') as id`,
  [SEED_ASSOC, unit1])).id;
check('an owner asks a question through the RPC', !!q1, `question ${q1}`);

await asService();
const q1Row = await one(`select * from public.owner_questions where id = $1`, [q1]);
check('the question carries the owner, the unit, and the asker automatically',
  q1Row.owner_id === owner1.id && q1Row.unit_id === unit1 &&
    q1Row.association_id === SEED_ASSOC && q1Row.asked_by_user_id === C &&
    q1Row.status === 'open',
  `owner=${q1Row.owner_id === owner1.id} unit=${q1Row.unit_id === unit1} asked_by=${q1Row.asked_by_user_id === C}`);

const outboxBoard = await q(
  `select * from public.email_outbox where owner_question_id = $1`, [q1]);
check('the board notification is queued in the outbox in the same moment',
  outboxBoard.length === 1 &&
    outboxBoard[0].kind === 'owner_question_to_board' &&
    outboxBoard[0].recipient_email === 'a@example.com' &&
    outboxBoard[0].status === 'queued' &&
    outboxBoard[0].subject.includes('Unit 1'),
  `${outboxBoard.length} row(s), to ${outboxBoard[0]?.recipient_email}, status ${outboxBoard[0]?.status}`);
await asSuper();

// ---------------------------------------------------- rule 4: the cap ---
await asUser(C);
const q2 = (await one(
  `select public.ask_board_question($1, $2, 'Can I see the current budget?') as id`,
  [SEED_ASSOC, unit1])).id;
check('a second open question is fine', !!q2, `question ${q2}`);
await expectRefused(
  'RULE 4: a third open question for the unit is refused, in plain words',
  /two questions waiting/,
  () => one(`select public.ask_board_question($1, $2, 'And a third thing?') as id`,
    [SEED_ASSOC, unit1]));
await expectRefused(
  'an empty question is refused',
  /Write your question first/,
  () => one(`select public.ask_board_question($1, $2, '   ') as id`,
    [SEED_ASSOC, unit1]));

// -------------------------------------------------- rule 1: privacy -----
async function oqCount() {
  return (await one(`select count(*)::int as n from public.owner_questions`)).n;
}
await asUser(D);
check('RULE 1: another owner reads ZERO of Unit 1\u2019s questions',
  (await oqCount()) === 0, 'Unit 2 owner session sees no rows');
await asUser(F);
check('RULE 1: a stranger reads zero questions', (await oqCount()) === 0, 'no rows');
await asUser(B);
check('RULE 1: another association\u2019s board reads zero questions',
  (await oqCount()) === 0, 'no rows');
await asUser(C);
check('the asking owner reads exactly their own two questions',
  (await oqCount()) === 2, 'own rows only');
await asUser(A);
check('the board reads all of its association\u2019s questions',
  (await oqCount()) === 2, 'board sees both');

// ------------------------------------------- writes only through RPCs ---
await asUser(C);
await expectRefused(
  'an owner cannot insert a question directly (RPC-only writes)',
  /permission denied/,
  () => q(`insert into public.owner_questions (association_id, unit_id, owner_id, question)
           values ($1, $2, $3, 'sneaky')`, [SEED_ASSOC, unit1, owner1.id]));
await asUser(A);
await expectRefused(
  'even the board cannot edit a question directly (RPC-only writes)',
  /permission denied/,
  () => q(`update public.owner_questions set question = 'edited' where id = $1`, [q1]));

// ------------------------------------------------- mark read + reply ----
await asUser(C);
await expectRefused(
  'an owner cannot mark their question read (board only)',
  /only a board member/,
  () => q(`select public.mark_owner_question_read($1)`, [q1]));
await asUser(A);
await q(`select public.mark_owner_question_read($1)`, [q1]);
await asService();
const readRow = await one(`select board_read_at from public.owner_questions where id = $1`, [q1]);
check('the board can mark a question read', readRow.board_read_at !== null,
  `board_read_at = ${readRow.board_read_at}`);
await asSuper();

await asUser(C);
await expectRefused(
  'an owner cannot reply to their own question (board only)',
  /only a board member/,
  () => q(`select public.reply_to_owner_question($1, 'answering myself')`, [q1]));

await asUser(A);
await q(`select public.reply_to_owner_question($1, 'The roof payment is due March 1 — a notice goes out in February.')`, [q1]);
await asService();
const answered = await one(`select * from public.owner_questions where id = $1`, [q1]);
check('RULE 2: the reply closes the item, stamped with who and when',
  answered.status === 'answered' &&
    answered.reply.includes('March 1') &&
    answered.replied_by_user_id === A &&
    answered.replied_at !== null &&
    answered.board_read_at !== null,
  `status=${answered.status} by=${answered.replied_by_user_id === A} at=${answered.replied_at}`);

const outboxReply = await q(
  `select * from public.email_outbox where owner_question_id = $1 and kind = 'board_reply_to_owner'`, [q1]);
check('the full answer is queued to the owner by email',
  outboxReply.length === 1 &&
    outboxReply[0].recipient_email === String(owner1.email) &&
    outboxReply[0].body.includes('March 1'),
  `${outboxReply.length} row(s) to ${outboxReply[0]?.recipient_email}`);
await asSuper();

// ------------------------------------------- rule 2: no second reply ----
await asUser(A);
await expectRefused(
  'RULE 2: a second reply is refused — answered questions are closed',
  /already been answered/,
  () => q(`select public.reply_to_owner_question($1, 'a second answer')`, [q1]));

await asService();
await expectRefused(
  'RULE 2 (freeze): even service_role cannot change the closed reply',
  /cannot be changed/,
  () => q(`update public.owner_questions set reply = 'rewritten' where id = $1`, [q1]));
await expectRefused(
  'RULE 2 (freeze): even service_role cannot reopen the closed question',
  /cannot be changed/,
  () => q(`update public.owner_questions set status = 'open', reply = null, replied_at = null, replied_by_user_id = null where id = $1`, [q1]));
await q(`update public.owner_questions set board_read_at = now() where id = $1`, [q1]);
const stillClosed = await one(`select status from public.owner_questions where id = $1`, [q1]);
check('the one field that may still move on a closed question is board_read_at',
  stillClosed.status === 'answered', 'read stamp updated, record untouched');
await asSuper();

// ------------------------------------------------- the cap frees up -----
await asUser(C);
const q3 = (await one(
  `select public.ask_board_question($1, $2, 'What day is the annual meeting?') as id`,
  [SEED_ASSOC, unit1])).id;
check('once the board answers, the unit may ask again (cap counts OPEN questions)',
  !!q3, `question ${q3}`);
await expectRefused(
  'and the cap binds again at two open',
  /two questions waiting/,
  () => one(`select public.ask_board_question($1, $2, 'One more?') as id`,
    [SEED_ASSOC, unit1]));

// ------------------------------------------------ former owner ----------
await asService();
await q(`update public.owners set ownership_end = '2026-12-19' where id = $1`, [owner3.id]);
await asSuper();
await asUser(E);
await expectRefused(
  'a former owner (ownership ended) can no longer ask — no former owners, ever',
  /Only the current owner/,
  () => one(`select public.ask_board_question($1, $2, 'I used to live here') as id`,
    [SEED_ASSOC, unit3]));

// ------------------------------------------- direction 2: broadcast -----
await asUser(C);
await expectRefused(
  'DIRECTION 2: an owner CANNOT send a question out (board-only — owners get no megaphone)',
  /only a board member/,
  () => q(`select public.ask_owners_question($1, 'Owners of the world, unite')`, [SEED_ASSOC]));

await asUser(A);
const bq = (await one(
  `select public.ask_owners_question($1, 'Are guests using parking spots that should be for owners?') as id`,
  [SEED_ASSOC])).id;
check('the board sends a question to all owners', !!bq, `broadcast ${bq}`);

await asService();
const expectedFanout = (await one(
  `select count(*)::int as n from public.owners
    where association_id = $1 and ownership_end is null
      and email is not null and not paper_only`, [SEED_ASSOC])).n;
const fanout = await q(
  `select * from public.email_outbox where board_question_id = $1 and kind = 'board_question_to_owners'`, [bq]);
check('the outbox fan-out reaches exactly the current owners with email who are not paper-only',
  fanout.length === expectedFanout &&
    !fanout.some((r) => r.recipient_email === String(owner2.email)) &&
    !fanout.some((r) => r.recipient_email === String(owner3.email)),
  `${fanout.length} queued of ${expectedFanout} eligible (paper-only Unit 2 and former Unit 3 excluded)`);
await asSuper();

// ------------------------------------------------------------- answers --
await asUser(C);
const ans1 = (await one(
  `select public.answer_board_question($1, $2, 'Yes — most weekends, by the pool gate.') as id`,
  [bq, unit1])).id;
check('Unit 1 answers the board\u2019s question', !!ans1, `answer ${ans1}`);
await asUser(D);
const ans2 = (await one(
  `select public.answer_board_question($1, $2, 'Twice this month on our row.') as id`,
  [bq, unit2])).id;
check('Unit 2 answers too', !!ans2, `answer ${ans2}`);

await asUser(C);
await expectRefused(
  'a second answer from the same unit is refused, in plain words',
  /already answered/,
  () => one(`select public.answer_board_question($1, $2, 'adding more') as id`, [bq, unit1]));
await expectRefused(
  'answering for someone else\u2019s unit is refused',
  /Only the current owner/,
  () => one(`select public.answer_board_question($1, $2, 'answering as Unit 2') as id`, [bq, unit2]));

// ------------------------------------------- answer privacy (the core) --
async function answerCount() {
  return (await one(`select count(*)::int as n from public.board_question_answers`)).n;
}
await asUser(C);
const cSees = await q(`select unit_id from public.board_question_answers`);
check('ANTI-DRAMA: Unit 1\u2019s owner reads ONLY their own answer',
  cSees.length === 1 && cSees[0].unit_id === unit1,
  `sees ${cSees.length} answer(s), own unit only`);
await asUser(D);
const dSees = await q(`select unit_id from public.board_question_answers`);
check('ANTI-DRAMA: Unit 2\u2019s owner reads ONLY their own answer',
  dSees.length === 1 && dSees[0].unit_id === unit2,
  `sees ${dSees.length} answer(s), own unit only`);
await asUser(F);
check('a stranger reads no answers', (await answerCount()) === 0, 'no rows');
await asUser(B);
check('another association\u2019s board reads no answers', (await answerCount()) === 0, 'no rows');
await asUser(A);
const boardSees = await q(
  `select a.answer, u.unit_label, o.display_name
     from public.board_question_answers a
     join public.units u on u.id = a.unit_id
     join public.owners o on o.id = a.owner_id
    order by a.created_at`);
check('the WHOLE BOARD reads every answer, with unit and owner name',
  boardSees.length === 2 &&
    boardSees[0].unit_label === 'Unit 1' &&
    boardSees[1].unit_label === 'Unit 2',
  boardSees.map((r) => `${r.unit_label}/${r.display_name}`).join(', '));

// ------------------------------------------- owners see the question ----
await asUser(C);
const cQuestions = await q(`select id from public.board_questions`);
check('owners can read the board\u2019s question itself (the question is not the secret — the answers are)',
  cQuestions.length === 1, 'one open question visible');
await asUser(F);
const fQuestions = await q(`select id from public.board_questions`);
check('a stranger cannot read the board\u2019s questions', fQuestions.length === 0, 'no rows');

// ------------------------------------------------------------- closing --
await asUser(A);
await q(`update public.board_questions
            set status = 'closed', closed_at = now()
          where id = $1`, [bq]);
await asUser(H);
await expectRefused(
  'after the board closes the question, further answers are refused',
  /closed/,
  () => one(`select public.answer_board_question($1, $2, 'late answer') as id`, [bq, unit4]));

// -------------------------------------------------------------- export --
await asUser(A);
const exp = (await one(`select public.generate_full_export($1, 'full') as r`, [SEED_ASSOC])).r;
await asService();
const payload = (await one(
  `select payload from public.exports where id = $1`, [exp.export_id])).payload;
check('the full export carries the owner questions, with the reply on the record',
  Array.isArray(payload.owner_questions) &&
    payload.owner_questions.length === 3 &&
    payload.owner_questions.some((r) => (r.reply ?? '').includes('March 1')),
  `${payload.owner_questions?.length} owner questions in the payload`);
check('the full export carries the broadcast and its answers (the handover paper trail)',
  Array.isArray(payload.board_questions) &&
    payload.board_questions.length === 1 &&
    Array.isArray(payload.board_question_answers) &&
    payload.board_question_answers.length === 2 &&
    payload.board_question_answers.some((r) => (r.answer ?? '').includes('pool gate')),
  `${payload.board_questions?.length} broadcast(s), ${payload.board_question_answers?.length} answer(s)`);
await asSuper();

// ------------------------------------------------------------- outbox ---
await asUser(A);
await expectRefused(
  'the email outbox is invisible to signed-in users (service-role only)',
  /permission denied/,
  () => q(`select * from public.email_outbox limit 1`));

// ---------------------------------------------------------------- report --
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
  console.log('FAILURES:');
  for (const f of failed) console.log(`  - ${f.name}`);
  process.exit(1);
}
