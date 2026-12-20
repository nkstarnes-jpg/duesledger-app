# Database rule proof (no Supabase project needed)

Runs the real migrations in `../../supabase/migrations/` (unmodified) plus
`../../supabase/seed.sql` against an embedded WASM Postgres
([PGlite](https://pglite.dev)), then executes the Phase 1 checks: migrations apply,
never-zero-board-admins, immutable ledger (incl. as `service_role`),
reversal corrections, RLS isolation between two associations, anon reads
nothing, owner-role scoping, the import sign-off gate, and the
`create_association` RPC. Exits non-zero if any check fails.

Re-run:

```sh
cd tests/db
npm install   # once; pulls @electric-sql/pglite only
npm test              # Phase 1 suite
npm run test:phase2   # Phase 2 suite (run-phase2.mjs)
```

`run-phase2.mjs` proves the Phase 2 money path on the same setup:
charge generation (monthly + quarterly, idempotent, split posting,
per-unit overrides), the fee-disclosure guard, the payment state
machine, duplicate-webhook idempotency (same transition twice + same
event id twice → one ledger posting), a forced ACH return with full
reversal, a failed payment posting nothing, late fees (flat and
percent-with-cap, never twice), delinquency ageing, a board-recorded
check payment, reconciliation matched and then flagging a planted
mismatch, `create_owner_payment` guards, and RLS on the new tables.
First proven 2026-12-18: 57/57 passed (Phase 1 suite: 55/55 including
the three new migration-apply records).

The only stub is what Supabase itself provides in production: the `auth`
schema with `auth.users`, `auth.uid()` (reads a session setting here; the
JWT claim in production), the `anon` / `authenticated` / `service_role`
roles, and Supabase-style default privileges. Nothing is deployed and
nothing leaves the machine.

First proven 2026-12-18: 52/52 passed. Report:
`~/workspace/proactivity/duesledger-db-proof-2026-12-18/db-proof-report.md`.

`run-phase3.mjs` (`npm run test:phase3`) proves the Phase 3 rules the
same way (fund transfers, reserve tracker, bank reconciliation, the
balance-verification mirror, frozen packets, the append-only audit
log). `run-phase4.mjs` (`npm run test:phase4`) proves Phase 4: the
magic-link claim (a fixture user whose email matches an owner record
gets linked + the owner membership; a stranger claims nothing), owner
data isolation, document publishing (refused without the redaction
attestation; owners see exactly the published documents), voting
(cast, double-vote refused, another unit's ballot refused, totals
hidden from owners until close, the delinquency filter), expenses
landing in the correct fund with reversal restoring it exactly,
check-vs-electronic allocation parity (identical fund postings,
identical allocations, the check number on the record), and the
close-association guards (wrong name refused, another association's
board member refused, a hand-set closing flag deletes nothing, raw
deletes still refused) plus the successful close (final export
returned, every child row gone, tombstone visible only to the
closer, safeguards still armed afterwards). First proven 2026-12-19:
Phase 1 61/61, Phase 2 63/63, Phase 3 62/62, Phase 4 74/74. (The
Phase 1–3 totals grew by exactly the three new migration-apply
records when the Phase 4 migrations landed; every original check is
unchanged and passing. The storage bucket + object policies are not
exercised here — PGlite has no storage schema, and migration 14's
guarded block skips them by design.)

`run-phase5.mjs` (`npm run test:phase5`) proves Phase 5: the
compliance calendar's SIRS/milestone gate fail-first (an unverified
building seeds nothing; verification seeds both on their own dates;
un-verifying removes them), derived deadlines (FL annual report,
budget adoption from the fiscal-year start), sync idempotency, status
recompute, the 90/30/7 reminder engine's one-send-per-threshold
idempotency, resale packets (the 10-business-day clock, generation
freezing the snapshot from the live books — immutable even for the
service role — delivery closing the calendar deadline, owners and
other associations reading none of the queue), the standalone full
export (frozen payload, balances equal to the ledger's sums), projects
& announcements (members read, board writes, no comments table
exists), the owner summary (fund balances + percent-funded recomputed
from the ledger) and board directory (names/roles, no emails),
close_association with Phase 5 rows present, and the **backup restore
drill**: every public table exported to per-table JSON in the backup
script's format, restored into a fresh migrations-only database, row
counts identical and every fund's balance reconciled to its ledger
sum. First proven 2026-12-19: Phase 1 64/64, Phase 2 66/66, Phase 3
65/65, Phase 4 77/77, Phase 5 64/64, fees 13/13. (The Phase 1–4
totals grew by exactly the three new migration-apply records when
the Phase 5 migrations landed; every original check is unchanged and
passing.)

`run-stage2.mjs` (`npm run test:stage2`) proves the Stage 2 platform
billing rules: `link_stripe_customer` (board-gated, sticky — a
different customer id is refused), `set_subscription_from_stripe`
(service_role only — a signed-in board member gets permission
denied; unknown subscriptions are a clean no-op; trialing→pilot,
active→active, past_due→past_due, canceled→cancelled, incomplete→
no-op, all mirrored onto `associations.subscription_status` in the
same transaction; the founding flag is sticky), and subscriptions
RLS (board reads its own row; owners and strangers read nothing; no
direct writes). First proven 2026-12-19, with all suites re-run
after the Stage 2 migrations landed: Phase 1 67/67, Phase 2 69/69,
Phase 3 68/68, Phase 4 80/80, Phase 5 67/67, Stage 2 40/40, fees
13/13. (Prior totals grew by exactly the three new migration-apply
records; every original check is unchanged and passing.)

`run-step-ahead.mjs` (`npm run test:stepahead`) proves the Dec 19, 2026
step-ahead batch's database rules: owners.paper_only (exists, defaults
false, board-writable through the owners RLS the print pack rides on),
and the autopay double-charge guard — the runner's per-charge insert
pattern run twice against one charge is refused while the first
payment is pending, processing, or succeeded; a failed attempt frees
the charge for a retry; manual payments and other charges are never
blocked; and a second ACTIVE enrollment per unit is refused. First
proven 2026-12-19: 39/39 (26 migration records + seed + 12 checks),
with all prior suites re-run green the same night (Phase 1 85,
Phase 2 84, Phase 3 83, Phase 4 88, Phase 5 72, Stage 2 45, fees 13,
static 19 — 528 checks total).

`run-questions.mjs` (`npm run test:questions`) proves the Dec 19, 2026
Questions feature's database rules (migration 27): the
questions_enabled switch defaults off and refuses asks while off;
owner questions carry owner + unit automatically and queue the board
notification in the email outbox; the two-open cap refuses a third in
plain words and frees when the board answers; RLS keeps each unit's
questions visible to that owner and the board only (another owner, a
stranger, and another association's board all read zero); writes are
RPC-only; one reply closes the item — a second reply is refused and a
freeze trigger refuses even service-role edits of the closed record;
former owners cannot ask. Direction 2: broadcasts are board-only;
the outbox fan-out reaches exactly the current, emailed, non-paper
owners; one answer per unit; owners read only their own unit's
answer while the board reads all with names; closing refuses further
answers; the full export carries all three Q&A sections; the outbox
is invisible to signed-in users. First proven 2026-12-19: 74/74
(27 migration records + seed + 46 checks), with all prior suites
re-run green the same night (Phase 1 86, Phase 2 85, Phase 3 84,
Phase 4 89, Phase 5 73, Stage 2 46, step-ahead 40, fees 13,
static 23 — 613 checks total).

`run-invites.mjs` (`npm run test:invites`) proves the Dec 20, 2026
Invite owners feature (migration 28): the bulk invite queues exactly
the qualifying owners (current, emailed, not paper-only, not signed
in, not already invited) and stamps invited_at on exactly them; the
returned counts sort every current owner into one bucket; a second
bulk run queues zero (the stamp is the never-twice gate); the queued
email names the association, the sign-in URL, the owner's own email
address in the instructions, their unit, and the check-payer line;
the per-owner resend queues exactly one more and refuses — in plain
words — the claimed, the paper-only, the email-less, and the former
owner; both doors are board-only; another association is never
touched. First proven 2026-12-20: 50/50 (28 migration records + seed
+ 21 checks), with all prior suites re-run green the same day
(Phase 1 87, Phase 2 86, Phase 3 85, Phase 4 90, Phase 5 74,
Stage 2 47, step-ahead 41, Questions 75, fees 13, year-end 9,
static 39 — 696 checks total). Migration 29 (same day) pointed the
invite email's human-facing links at www.duesledger.com per Nick's
www rule; the Invites suite now pins the www body text (51 checks)
and every suite re-ran green at 706 checks total (Phase 1 88,
Phase 2 87, Phase 3 86, Phase 4 91, Phase 5 75, Stage 2 48,
step-ahead 42, Questions 76, fees 13, year-end 9, static 40).
