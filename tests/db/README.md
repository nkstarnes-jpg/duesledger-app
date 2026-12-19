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
