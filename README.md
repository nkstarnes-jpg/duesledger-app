# DuesLedger app — Phases 1 + 2 + 3 + 4 + 5, plus Stage 2 billing

Next.js (App Router) + Supabase (Postgres + Auth) + Stripe Connect.

- **Phase 1 (built + DB-proven):** accounts, association setup, owner
  roster, CSV roster import behind a treasurer sign-off gate, on top of
  the two-fund immutable ledger foundation.
- **Phase 2 (built + DB-proven):** dues charge generation, Stripe
  Connect payments (association is merchant of record — DuesLedger
  never holds funds), fee pass-through at cost with disclosure stored
  on the payment record, autopay, idempotent webhooks, ACH
  returns/failures, reconciliation, delinquency ageing + late fees +
  reminder drafts.
- **Phase 3 (built + DB-proven):** two-fund ledger completion —
  board-approved fund transfers (the only cross-fund path; reserve-out
  transfers flagged), the reserve tracker (studies + components,
  percent-funded from the ledger), bank statement reconciliation
  (CSV import, deterministic matching, mismatches stored and loud),
  the cached-balance mirror with ledger verification, the append-only
  audit log, and the one-click treasurer packet (printable snapshot;
  a handover kind feeds Phase 5's full export).
- **Phase 4 (built + DB-proven):** the owner portal with magic-link
  sign-in (Supabase Auth OTP; `claim_owner_portal` links the owner
  records carrying the login's email and grants the read-only owner
  membership — the portal shows balance due, Pay Dues / autopay via
  the Phase 2 pay page, printable receipts, and published documents),
  the documents vault (private `documents` storage bucket; publishing
  to owners requires a board member's redaction attestation, enforced
  by the `set_document_visibility` RPC), voting (one ballot per unit
  enforced by `cast_ballot` + a unique constraint; owners see turnout
  while open and totals after close; the board always sees the ballot
  record), expense entry with vault receipts (proper two-fund ledger
  entries via `record_expense`; corrections are `reverse_expense`
  reversal entries, never edits), Mark Check Received on the roster
  (paper checks allocated oldest-first through the same
  `record_manual_payment` path as electronic payments, check number
  recorded), and the close-association path (type the legal name,
  download the final handover export first, then the
  `close_association` RPC closes in one transaction — final export
  generated, closure tombstone written, and the delete performed under
  a transaction-local flag that is the safeguard triggers' one narrow
  exception; triggers are never disabled).
- **Phase 5 (built + DB-proven):** the Florida compliance calendar
  (deadline types per DATA_MODEL §11, derived from the association's
  own verified facts — SIRS and milestone-inspection items appear ONLY
  for board-verified 3+ story buildings; 90/30/7-day reminder sends,
  one per threshold, ever; "not legal advice" on every render), resale
  / estoppel packets (request intake with the FL 10-business-day
  statutory clock, one-click generation freezing a snapshot from the
  live books — immutable even for the service role — and delivery
  tracking that closes the calendar deadline), the standalone full
  export + treasurer handover ZIP (frozen payload on the exports row,
  7-day download window), owner-portal budget & reserve health,
  projects & repairs status, one-way board announcements (no comments
  anywhere — there is no comments table), the board directory (names +
  roles, no emails), the in-app help link, and the nightly backup
  export script with a proven restore drill (every table exported to
  JSON, restored into a fresh migrations-only database, balances
  reconciled to the ledger).
- **Stage 2 — $39 platform billing (built + DB-proven):** the
  `subscriptions` table (DATA_MODEL §16) and the Billing page. Boards
  pay Camfront LLC $39/mo (or $468/yr, ACH offered as the annual rail)
  on the PLATFORM Stripe account — a separate money path from dues,
  which still never touch DuesLedger. Checkout and the customer portal
  are Stripe-hosted (no card forms here). Webhook subscription events
  share `/api/stripe/webhook` with the Connect events (each family
  verifies against its own secret; `event.account` decides the
  dispatch) and land in the service-only `set_subscription_from_stripe`
  RPC, which mirrors status onto `associations.subscription_status`.
  Founding Boards: promotion code `FOUNDINGBOARD` (100% off 3 months)
  plus a 30-day trial on the founding checkout path — see the go-live
  list below for exactly how the founder applies it. With no price ids
  configured the billing code is inert and pilots run free.

Nothing here is deployed, no external accounts were created for this
build, and no real association data belongs in it yet. With no Stripe
keys configured the app runs in **fixture mode** (see below) — the
money path is fully exercisable offline and no real money can move.

---

## Run it locally

### Database proof (no Docker, no Supabase project, $0)

The database rules for both phases are proven on an embedded WASM
Postgres (PGlite) that runs the real migrations unmodified:

```bash
cd app/tests/db
npm install
npm test              # Phase 1 suite — 67/67 on 2026-12-19
npm run test:phase2   # Phase 2 suite — 69/69 on 2026-12-19
npm run test:phase3   # Phase 3 suite — 68/68 on 2026-12-19
npm run test:phase4   # Phase 4 suite — 80/80 on 2026-12-19
npm run test:phase5   # Phase 5 suite — 67/67 on 2026-12-19
npm run test:stage2   # Stage 2 billing suite — 40/40 on 2026-12-19

cd app/tests/fees
node run.mjs          # fee-quote math — 13/13 on 2026-12-18
```

(Suite counts grow as migrations are added — each suite replays every
migration file and checks it applies.)

Phase 1 report: `~/workspace/proactivity/duesledger-db-proof-2026-12-18/db-proof-report.md`.

### The app itself

You need a Supabase stack for the app to talk to. Two ways:

**Option A — local Supabase.** Requires Docker and the Supabase CLI
(`brew install supabase/tap/supabase` on the Mac).

```bash
cd app
supabase start          # local Postgres + Auth + Studio
supabase db reset       # runs migrations + supabase/seed.sql (SAMPLE data)
cp .env.example .env.local   # defaults point at the local stack;
                             # `supabase start` prints the real anon key
npm install
npm run dev             # http://localhost:3000
```

Then, to see the sample association:

1. Sign up in the app with your own email (local config has email
   confirmation off, so you're in immediately).
2. Open `supabase/link-sample-user.sql`, replace `you@example.com` with
   your signup email, and run it in the local Studio SQL editor
   (http://127.0.0.1:54323). This makes you treasurer of the SAMPLE
   "Sunset Palms Condos" (32 units, Tampa — fictional).
3. Reload the app: Sunset Palms appears under "My associations", with
   Operating **$12,840** and Reserve **$38,250** on the dashboard.

To test the import flow instead: create a fresh association in the app,
then import `supabase/sample-roster.csv` (32 messy-but-valid rows for a
different fictional association).

**Option B — a hosted Supabase project.**

1. Create a project at supabase.com (owner does this — see the list at
   the bottom of this file).
2. Apply the migrations in order: `supabase link --project-ref <ref>`
   then `supabase db push` (or paste each file in
   `supabase/migrations/` into the SQL editor, in filename order). Do
   **not** run `seed.sql` on a hosted project you care about — it is
   fictional sample data.
3. In the project's Auth settings, set the Site URL to your app origin
   and add `<origin>/auth/callback` to the redirect URLs; turn email
   confirmations ON (they are off only in the local `config.toml`).
4. Put the project URL + keys in `.env.local` (see `.env.example`).

### Fixture mode vs Stripe test mode

Phase 2 runs in one of two modes, decided purely by environment
variables (`.env.example` documents them):

- **Fixture mode** (no `STRIPE_SECRET_KEY`, or
  `DUESLEDGER_FIXTURE_MODE=1`): everything works except real money
  movement. The pay page shows real fee quotes, creates real payment
  records through the same RPCs, and a clearly-labeled test panel
  drives payments through the same database state machine the webhook
  drives. Connect onboarding buttons are disabled with an explanation.
- **Stripe test mode** (`sk_test_…` keys set): owners are redirected
  to Stripe Checkout hosted **on the association's connected account**;
  the webhook route at `/api/stripe/webhook` verifies signatures,
  records each event once, and drives the same state machine.

---

## What is implemented

**Database** (`supabase/migrations/`, applied in filename order):

| File | Contents |
|---|---|
| `…000001_foundation.sql` | Extensions, enums, `profiles` (mirrors Supabase Auth), `associations`, `memberships`, the **never-zero-board-admins trigger**, profile-on-signup trigger |
| `…000002_roster_funds.sql` | `units` (with auto unit-count sync), `owners` + ownership history, `dues_schedules` (split must sum to the amount), `funds` (system-fund protection), `charges` |
| `…000003_ledger.sql` | `ledger_entries` — **immutable**: UPDATE/DELETE revoked from API roles *and* blocked by a trigger for every role; corrections are `reversal` entries; `fund_balances` / `unit_balances` views (security-invoker) |
| `…000004_imports.sql` | `import_batches` + `import_rows` staging tables |
| `…000005_rls.sql` | RLS on every Phase 1 table: members see only their association; owners see only their own records; **no anon access anywhere** |
| `…000006_functions.sql` | Batch status-transition guard, `create_association` RPC, `commit_import_batch` RPC (the only path from staged rows to the books) |
| `…000007_payments.sql` | Phase 2 tables: `payments` (fee disclosure is a database-enforced CHECK — a Stripe payment cannot exist without `fee_disclosed_at`), `payment_allocations`, `stripe_events` (event id is the primary key = dedupe anchor), `autopay_enrollments` (one ACTIVE per unit), `reminder_drafts`, `reconciliation_runs`; idempotency unique indexes on ledger postings |
| `…000008_payment_functions.sql` | The money-path RPCs: `generate_charges` (monthly/quarterly, split posting, per-unit overrides, conflict-proof), `apply_payment_transition` (**the** payment state machine — the only status path; posts on success, reverses on return/refund), `post_payment_to_ledger` (allocations + one entry per fund, `posted_at` guard), `apply_late_fees` (flat / percent / cap, never twice per charge), `record_manual_payment` (check/cash through the same posting path), `create_owner_payment` (owner-checked, fee rules enforced), `run_reconciliation`, and the `unit_ageing` view (current / 30 / 60 / 90+) |
| `…000009_payments_rls.sql` | RLS for Phase 2 tables: payments visible to bookkeeper roles + the unit's owner; `stripe_events` has **no policies and no grants** for API roles (service_role only); reminder drafts are board-only; no direct writes to money tables — writes happen only via the definer RPCs or the service-role webhook path |
| `…000010_reserves_bank.sql` | Phase 3 tables: `documents` (metadata only — file storage is Phase 4), `reserve_studies` + `reserve_components` (scope trigger: a component's fund must be a reserve fund of the same association), `reserve_study_funding` + `association_reserve_status` views (percent-funded = all reserve funds' ledger balance ÷ the latest study's required total), `fund_transfers`, `fund_balance_cache` + `balance_verification_runs`, `bank_import_batches` + `bank_statement_lines` + `bank_reconciliation_runs`, `treasurer_packets` (frozen jsonb snapshot), `audit_log` (**append-only**: UPDATE/DELETE trigger-blocked for every role, write grants revoked) |
| `…000011_phase3_functions.sql` | The Phase 3 RPCs (all security-definer, board/bookkeeper-gated): `post_fund_transfer` (validates funds, balance, and association; writes the transfer row + a balanced pair of ledger entries + audit), `refresh_fund_balance_cache` / `run_balance_verification` (recompute per fund two ways; name any cache row that disagrees — the ledger always wins), `import_bank_lines` (all-or-nothing), `auto_match_bank_lines` (deterministic: exactly-one-candidate or it stays unmatched), `match_bank_line` / `unmatch_bank_line` / `ignore_bank_line`, `run_bank_reconciliation` (matched only when nothing hangs on either side), `generate_treasurer_packet` (assembles + freezes the whole snapshot in one call) |
| `…000012_phase3_rls.sql` | RLS for Phase 3 tables: bookkeeper reads on all money-adjacent tables with writes only via the RPCs; documents are the one member-visible table (owners see only `visibility = 'owners'` rows of their own association); board manages studies/components/documents; no anon access anywhere |
| `…000013_phase4_schema.sql` | Phase 4 tables: `votes` (options as a 2–10 item jsonb array, opens/closes window, `exclude_delinquent` flag) + `ballots` (**unique (vote_id, unit_id)** — the one-unit-one-vote backstop), `expenses` (receipt + ledger-entry links, scope trigger keeps fund/receipt/entries inside the expense's own association); `documents` gains file metadata + redaction-attestation columns; `payments` gains `check_number` |
| `…000014_phase4_functions.sql` | The Phase 4 RPCs (security-definer): `claim_owner_portal` (magic-link back half — links owner rows whose email matches the login, grants the owner membership, idempotent), `cast_ballot` (open + window + current-owner + valid-choice + optional delinquency checks), `get_vote_results` (totals-only; owners see totals only after close, the board always), `record_expense` / `reverse_expense` (ledger entry / reversal entry — history is never edited), `set_document_visibility` (publishing to owners requires the redaction attestation), `record_manual_payment` recreated with an appended defaulted `p_check_number`; the private `documents` storage bucket + object policies (guarded on the storage schema existing — the PGlite suites skip this block by design) |
| `…000015_phase4_rls_close.sql` | RLS for votes/ballots/expenses (ballots and expenses are write-via-RPC only; an owner sees only their own units' ballot rows); the `association_closures` tombstone (no FK to the deleted association; visible only to the person who closed it); the four safeguard triggers (`block_ledger_mutation`, `block_audit_mutation`, `enforce_not_last_board_admin`, `protect_system_funds`) learn ONE narrow exception — a DELETE excused only when the transaction-local `duesledger.closing_association` setting names that row's association, which only `close_association` sets, after the board check, the exact-legal-name confirmation, and generating the final handover export in the same transaction (with ordered pre-deletes for the RESTRICT cross-edges). UPDATEs are never excused; a client that sets the flag by hand still deletes nothing (no DELETE policy exists) |
| `…000016_phase5_schema.sql` | Phase 5 tables: `compliance_deadlines` + `deadline_reminder_sends` (unique (deadline, days_before) — one send per threshold, ever), `resale_packets` (frozen snapshot; the freeze trigger binds service_role too), `exports` (frozen payload + 7-day window), `projects`, `announcements` (no comments table exists, by design); `associations` gains verified building facts; `add_business_days` (the FL 10-business-day resale clock) |
| `…000017_phase5_functions.sql` | The Phase 5 RPCs: `sync_compliance_deadlines` (derives the calendar from verified facts; SIRS/milestone gated on verified 3+ stories), `generate_deadline_reminders`, `request/generate/deliver/expire_resale_packet`, `generate_full_export` (generalizes the close export; the close path itself is untouched), `get_owner_association_summary`, `get_board_directory` |
| `…000018_phase5_rls_close.sql` | RLS for the Phase 5 tables (bookkeeper/board reads, RPC-only writes; members read projects + announcements); `close_association` recreated with exactly one change — `resale_packets` joins the ordered pre-deletes (its unit link is RESTRICT) |
| `…000019_billing_schema.sql` | Stage 2: `subscriptions` (DATA_MODEL §16 — platform Stripe customer/subscription ids, plan `flat_39`, interval, status, pilot + founding flags, period/trial ends; Stripe ids only, never card data) |
| `…000020_billing_functions.sql` | `link_stripe_customer` (board-gated; the customer link is sticky — a different customer id is refused) and `set_subscription_from_stripe` (service_role ONLY, like `apply_payment_transition`; maps Stripe statuses onto `subscription_status` and mirrors onto `associations` in the same transaction; `incomplete` is a no-op verdict) |
| `…000021_billing_rls.sql` | `subscriptions` RLS: board members of the association read; owners never see platform billing; no direct writes (RPC-only) |

**App** (`src/`):

Phase 1: auth (Supabase email + password), "My associations",
association creation, role-aware shell, dashboard (fund balances from
the ledger views), roster management, and the CSV import flow
(preview → stage → treasurer sign-off → commit RPC).

Phase 2 additions:

- **Dues** (board): schedule list + creation form (amount, cadence,
  operating/reserve split, late-fee rule), one-click charge generation
  for a period (safe to re-run), charges table with status.
- **Payments** (board): Stripe Connect panel (Express onboarding link
  flow, status sync, dashboard link, cards on/off — off by default),
  board-recorded check/cash payments, recent payments with failure
  reasons in plain words, autopay enrollment list + "run autopay now",
  and the reconciliation panel (run the check, see past runs; a
  mismatch is loud, never auto-adjusted).
- **Delinquency** (board): ageing table (current / 1–30 / 31–60 /
  61–90 / 90+, charges owed vs balance incl. fees), "apply late fees"
  button, and reminder drafts — created from the unit's real balance,
  editable, marked sent by hand. **The bright line is printed on the
  page: DuesLedger never writes or sends lien/collections/legal
  letters and never files anything.** There is no send path in the
  code at all.
- **Pay dues** (owner): the minimal Phase 2 owner surface — balance
  from the ledger, open charges, per-charge and full-balance payment
  with the **fee quote shown before paying** (ACH default; card only
  when the board enabled it), autopay enroll/pause/resume/cancel, and
  payment history with plain-words failure reasons. In fixture mode, a
  labeled test panel stands in for Stripe's webhooks.
- **Webhook route** (`/api/stripe/webhook`): signature-verified,
  records each Connect event once in `stripe_events`, resolves the
  payment (Checkout metadata → PaymentIntent id), and applies
  transitions through the same RPC the fixture panel uses. ACH
  semantics handled: `payment_failed` after a success is a **return**
  (reversal), before success it is a failure (nothing posted). Full
  refunds reverse; partial refunds are flagged for manual handling,
  never silently mis-posted.
- **Stripe library** (`src/lib/stripe/`): `fees.ts` (pure integer-cent
  quote math — ACH 0.8% capped at $5, card 2.9% + $0.30, grossed up so
  the dues amount is fully covered; unit-tested), `connect.ts`
  (Express account creation, onboarding/dashboard links, status sync,
  Checkout sessions on the connected account with dues and fee as
  separate line items, off-session autopay charges), `server.ts`
  (client + fixture-mode detection), `failure-reasons.ts` (bank codes
  → plain words).

Phase 3 additions:

- **Reserves** (board): the reserve picture — ledger balance,
  study-required total, percent funded, shortfall, underfunding flag —
  from the `association_reserve_status` view; study recording form
  (entered exactly as the licensed firm delivered it; the app never
  prepares a study), component list + add form, reserve sub-fund
  creation, the transfer form (posts through `post_fund_transfer`;
  a reserve→operating transfer is confirmed back as flagged), and the
  recent-transfers table with out-of-reserve badges.
- **Bank** (board): balance cache vs. ledger table with per-fund
  agree/disagree badges, refresh + verification buttons; statement
  CSV import (browser-side parse + preview via `parseBankCsv`, then
  the all-or-nothing RPC); statement lines with auto-match, manual
  match (to an unmatched succeeded payment or expense entry),
  unmatch, and set-aside-with-note; reconciliation runs with past-run
  history — a mismatch result is shown as an error, never softened.
- **Packet** (board): generate a treasurer packet or handover packet
  (optional period scope), past-packet list with the frozen headline
  numbers, and a printable detail page (`/packet/[id]`) rendering the
  snapshot — fund balances, ledger summary, billed vs. collected,
  delinquency ageing, reserve status, transfers out of reserve,
  unmatched bank items, roster, and (handover kind) the board roster,
  account status, and handover checklist. Print CSS strips the app
  chrome; the browser's "save as PDF" is the PDF path.
- **Dashboard**: the reserve card now sums **all** reserve funds
  (sub-funds included — the Phase 1/2 card summed only root funds,
  which would understate the reserve once transfers move money into
  sub-funds) and shows the real percent-funded picture when a study
  exists.

**Seed** (`supabase/seed.sql`): SAMPLE Sunset Palms Condos — 32 units,
32 fictional owners, $250/mo dues schedule ($190 operating / $60
reserve), opening ledger entries of $12,840 operating + $38,250
reserve. Phase 3 adds a SAMPLE reserve study (Suncoast Reserve
Advisors, 2025-06-01) with three components — Roof $30,000, Paving
$18,500, Paint & waterproofing $13,200 required; $61,700 total, so
the seeded reserve picture is checkable by hand: $38,250 / $61,700 =
**61.99% funded**, $23,450 short — plus one SAMPLE document row.
Clearly labeled SAMPLE in the data itself.

## What is stubbed or not built yet

- **Live autopay bank collection.** Enrollment state, the run logic,
  and the off-session charge code are built, and fixture-mode
  enrollment works end to end. But collecting an owner's bank account
  for real requires a Stripe Elements/SetupIntent form, which belongs
  to the **Phase 4 owner portal** — with live keys, the enroll button
  says exactly that instead of faking it.
- **Stripe disputes / chargebacks** are not handled (no
  `charge.dispute.*` handling); a dispute would surface only as a
  reconciliation mismatch. Boards see disputes in their Stripe
  dashboard. Deliberate Phase 2 scope call — flagged here, not hidden.
- **Partial refunds** are flagged for manual handling (see webhook
  notes); only full refunds reverse automatically.
- **Special-assessment charge generation** is excluded from
  `generate_charges` in Phase 2 (schedules can be marked as
  assessments, but generation skips them). Phase 3 did not add it
  either — it remains open, to land with a future treasurer-tools
  pass.
- **Charge write-offs** exist as a status (`written_off`) that ageing
  and late fees respect, but there is no board UI/RPC to write a
  charge off yet.
- **Document files.** Phase 3 builds the `documents` metadata table,
  its visibility rules, and the packet's document counts — but there
  is no upload UI and no file storage yet (`storage_key` is nullable
  until then). The document vault is **Phase 4**.
- **Bank sync.** Statement import is CSV-only, per BUILD_ORDER Phase
  3 ("CSV statement import first, sync later"). No bank-feed
  integration exists.
- **Packet PDF.** The packet is a print-styled page; "Print / save as
  PDF" uses the browser. There is no server-side PDF generator.
- **Owner portal (full), document vault, voting** — Phase 4. Phase 2's
  pay surface is deliberately balance + pay + autopay only.
- **Compliance calendar, resale packets, full export** — Phase 5.
- **Invite links / member management UI, password-reset UI, 2FA** —
  still unbuilt (Phase 1 notes); memberships exist at the data layer.
- Types in `src/lib/types.ts` are hand-written to mirror the
  migrations; once a project exists they can be replaced with
  generated types (`supabase gen types typescript`).

## Exit-check status

### Phase 1 (BUILD_ORDER) — updated by the 2026-12-18 DB proof

| Exit check | Status |
|---|---|
| 32-unit sample association imports cleanly from a messy spreadsheet-grade CSV | **Proven at the parser + database layers**: parser run against the real sample CSV (32 rows, 0 errors); the full staging → sign-off → commit path executed on embedded Postgres in the proof harness (55/55 suite). The in-browser click-through still needs a running app + Supabase stack. |
| A second user with an owner role cannot reach board screens | **Proven at the database layer** (RLS checks in both suites: owner-role users see only their own rows; board screens also check membership server-side). Live two-browser demonstration still pending a running stack. |
| Sign-off gate provably blocks ledger writes before approval | **Proven on embedded Postgres**: commit before sign-off fails, direct status flips fail, ledger refuses UPDATE/DELETE even as service_role. |
| Association creation makes system funds automatically | **Proven on embedded Postgres** via the `create_association` RPC checks. |

### Phase 2 (BUILD_ORDER) — proven 2026-12-18 on embedded Postgres

| Exit check | Status |
|---|---|
| Generate a month of charges → correct split posts to ledger | **Proven** (Phase 2 suite): 32 charges, $250 = $190 operating / $60 reserve, fund balances move exactly; quarterly ($900 = $600/$300) and per-unit override ($300 → $228/$72) also proven; re-running generation creates nothing. |
| Owner pays by ACH in test mode → ledger updates, receipt data correct | **Proven at the state-machine layer**: payment rows driven pending → processing → succeeded exactly as the webhook drives them; posting allocates dues across funds and marks the charge paid. **Unproven against real Stripe**: no Stripe account/keys exist yet (by design — local code only), so the Checkout redirect + signed-webhook round trip has never run. Fixture mode is the stand-in. |
| Card payment works with the fee disclosed before paying | **Proven in code + database**: fee math unit-tested (13/13, including the exact $250 → $2.02 fee / $252.02 total case); the pay page renders the quote before the pay action; the database refuses any Stripe payment row without `fee_disclosed_at` (suite-proven). Live card round trip unproven (same reason as above). |
| Autopay charges on schedule | **Partially proven**: enrollment constraints (one active per unit, owner-only, RLS) are suite-proven; the board "run autopay" action and off-session charge code are built and fixture-mode runs post correctly through the state machine. No scheduler exists yet (runs are board-triggered), and live bank collection waits on the Phase 4 portal form (see stubs). |
| A failed/returned ACH reverses cleanly and the owner is notified in plain language | **Reversal proven**: forced return after success produced exactly 2 reversal entries, re-opened the charge, and restored the unit balance; failure before success posted nothing; plain-words reasons are stored on the payment and shown on both payment screens. "Notified" = shown in-app; email notification is not built (no email sending setup exists yet). |
| Reconciliation report matches Stripe to the penny | **Proven**: a clean run matched ($750 = $750, difference 0); a planted $40 orphan ledger entry was flagged as a mismatch with the orphan identified. Note the check compares the payments mirror (our record of Stripe) to the ledger — comparing against Stripe's own API totals happens in the same run once live keys exist; the mirror is written only by Stripe-driven transitions. |
| Delinquency ageing + late fees + reminder drafts | **Proven**: ageing buckets verified against known balances; flat $25 fees (62 across two periods, never twice) and percent-with-cap fees (10% of $250 → capped $20) both suite-proven; reminder drafts are board-only (RLS-proven) and no send path exists in the code. |

**The must-work-100% money path** (BUILD_ORDER): duplicate webhook
fire-tested at the database layer — the same event id stored once,
the same transition applied twice is a no-op verdict, a direct
re-post is refused by `posted_at`, and unique indexes backstop all
three (Phase 2 suite). ACH return after success reverses (proven).
Partial payments allocate oldest-first and leave the remainder owed
(proven: $500 against a $900 charge split $333.33/$166.67 pro-rata,
charge `partially_paid`, remainder completes it; a $100 overpayment
posts as unapplied credit). Refund reverses (proven). Reconciliation
flags mismatch (proven).

### Phase 3 (BUILD_ORDER) — proven 2026-12-18 on embedded Postgres

| Exit check | Status |
|---|---|
| Checklist item 4: operating and reserve balances cannot be mixed by a normal workflow | **Proven**: split posting is unchanged from Phase 2, and the ONLY cross-fund path is `post_fund_transfer` — board-only, explicit, balance-checked, written to the ledger as a balanced pair plus an audit row; a reserve→operating transfer is flagged `out_of_reserve` on the transfer, in the packet, and on the Reserves page. Suite-proven refusals: non-board caller, overdraft, cross-association fund, same-fund, zero amount. |
| Checklist item 5: opening balances imported and signed off by the treasurer before go-live | **Delivered in Phase 1, unchanged**: the roster import sign-off gate (suite-proven there); Phase 3 does not touch it and the Phase 1 suite still passes (58/58). |
| Reconciliation test: cached balances deliberately corrupted → detected and reported against ledger sums | **Proven** (Phase 3 suite): after a refresh + clean verification, one fund's cache row was overwritten with a wrong value as superuser; the next `run_balance_verification` returned `mismatch`, named the fund, and reported ledger $4,000.00 vs cached $9,999.00 (difference $5,999.00). A refresh restored a clean `matched` run; the ledger never moved. |
| Percent-funded matches a hand-computed fixture | **Proven**: seed study requires $61,700; the ledger holds $38,250 → **61.99%** funded, $23,450 shortfall, underfunded flag set. After a $5,000 intra-reserve transfer the figure is unchanged (61.99%); after $1,000 leaves reserves for operating it moves to **60.37%** ($37,250 held); after January activity in the suite's flow it reads **63.39%** ($39,110 held, $22,590 short). All three figures hand-computed and asserted exactly. |
| Treasurer packet contents verified against the sample association's ledger | **Proven**: a packet generated on the untouched seed shows operating **$12,840** / reserve **$38,250**, a 32-row roster, 61.99% funded, and an empty delinquency list. A second packet after the suite's full activity matches hand-computed totals to the cent (operating $19,190.01, reserve $39,110, delinquency 31 units / $7,750, billed $8,000 vs collected $250), lists exactly the one out-of-reserve transfer, and is **frozen** — a later transfer does not change the stored snapshot (asserted). |
| Bank reconciliation flags a forced mismatch | **Proven**: a 4-line statement import ($250.00 in / −$551.99 out) auto-matched the Stripe payout and the landscaper exactly; the run flagged `mismatch` naming the 2 unexplained lines. After the board set one aside (bank fee, with note) and matched the other to a newly recorded expense, the re-run was `matched`. Owners and anonymous users see no bank data (RLS suite-proven). |

**Verified on this machine**: Phase 1 DB suite 58/58, Phase 2 DB
suite 60/60, Phase 3 DB suite 59/59, fee suite 13/13 (all on embedded
Postgres / Node, real migration files), `tsc --noEmit` clean,
`eslint src` clean, `next build` clean — 19 routes including the four
new ones (`reserves`, `bank`, `packet`, `packet/[packetId]`). **Not
executed anywhere yet**: the Next.js pages against a live Supabase
stack (PostgREST / GoTrue behavior) — the Phase 3 pages follow the
exact query/RPC patterns of Phases 1–2 but have not run against
PostgREST — and anything against real Stripe; both need the
owner-supplied accounts below.

## Assumptions made

Phase 1 assumptions 1–6 stand (Supabase Auth; balances are views;
opening balances post to Operating; "board admin" = any board role;
import errors fixed by re-upload; email confirmation off locally, on
in production). Phase 2 adds:

7. **`payments.amount` is the gross total the payer paid, fee
   included.** Only `amount − processing_fee` (the dues portion) ever
   posts to the ledger, so fund balances are always dues money, never
   fee-inflated. The fee itself is Stripe's revenue, disclosed to the
   payer and stored on the record.
8. **Posting aggregates to one ledger entry per fund per payment.**
   Allocations are tracked per charge in `payment_allocations` (the
   detail), while the ledger gets one operating + one reserve entry
   (the proof). This is what makes the idempotency unique indexes a
   complete guard.
9. **Overpayment beyond all open charges posts as unapplied credit**
   to the Operating fund (it reduces the unit's balance below zero,
   i.e. a credit the next charges absorb).
10. **A charge's due date is the first day of its period** (monthly:
    the 1st; quarterly: the quarter's first day). Late-fee grace counts
    from there.
11. **Late fees execute the board's configured rule exactly** — flat,
    percent-of-outstanding, optional cap. Whether a rule complies with
    state law or the association's bylaws is the board's
    responsibility in Phase 2; the Phase 5 Florida compliance pack is
    where statutory caps get encoded. DuesLedger never invents a fee.
12. **`fee_disclosed_at` is stamped when the payment record is
    created**, because the pay page renders the exact quote before the
    owner confirms, and the RPC that creates the record is the
    confirmation. Manual (check/cash) payments leave it NULL — there
    is no processing fee to disclose — and the CHECK constraint only
    binds payments that carry a Stripe PaymentIntent.
13. **ACH returns arrive as `payment_intent.payment_failed` after
    success.** That is Stripe's documented async-ACH behavior; the
    webhook maps it to `returned` when the payment had succeeded and
    `failed` otherwise.
14. **The reconciliation "Stripe-side" total is the payments mirror**
    (rows written only by Stripe-driven transitions and board-recorded
    manual payments), not a live Stripe API pull. With live keys, a
    future hardening step can cross-check the mirror against the
    Stripe API; the ledger-vs-mirror check already catches every
    posting bug class.

Phase 3 adds:

15. **The packet's "budget vs. actual" is billed vs. collected.**
    DATA_MODEL defines no budget table, so the honest comparison the
    data supports is: charges billed in the period (with their
    operating/reserve split) vs. what owners actually paid against
    those charges, with a collection rate. If a real annual-budget
    table is wanted, it is a schema addition for a later phase — the
    packet section is named for what it measures, not dressed up as
    something it is not.
16. **Packet balances are all-time; the period scopes only the
    summaries.** Fund balances, delinquency, roster, and reserve
    status are as of generation; the period bounds the ledger
    summary, billed-vs-collected, and the transfers list. This is
    stated on the generate form and the packet itself.
17. **A component's sub-fund link is optional** (`fund_id` nullable):
    the funded math always uses the association's whole reserve
    balance against the study total; sub-funds are for visibility,
    and the scope trigger still guarantees any linked fund is a
    reserve fund of the same association.
18. **Bank auto-match windows are conventions, stated in the code:**
    a money-in line matches a succeeded payment whose dues portion
    equals the line amount and whose receipt date falls within
    −1/+7 days of the statement date (payouts land after success);
    a money-out line matches an expense entry of equal amount within
    ±5 days. Zero or 2+ candidates → the line stays unmatched for a
    human. Nothing is ever force-matched.
19. **The balance cache has exactly one writer**
    (`refresh_fund_balance_cache`) and nothing in the product reads
    it for a decision — it exists so Phase 4+ read paths can be fast
    with a verification trail. Verification treats a missing cache
    row as a mismatch (`cache_missing`), and differences are reported
    as cached − ledger.
20. **Statement amounts are stored from the bank's perspective**
    (money in positive), matching how banks print them; the ledger
    keeps its own sign convention and the matcher bridges the two.

## What the owner must provide to take this live

Everything from Phase 1 (nothing was created during this build):

1. **A Supabase project** (supabase.com, under the Camfront LLC
   accounts) and, from Project Settings → API: Project URL →
   `NEXT_PUBLIC_SUPABASE_URL`, anon key → `NEXT_PUBLIC_SUPABASE_ANON_KEY`,
   service_role key → `SUPABASE_SERVICE_ROLE_KEY` (server-only; now
   actually used — by the webhook route and autopay runs).
2. **Auth settings in that project**: Site URL + redirect URL for
   `/auth/callback` set to the deployed app origin; email confirmations
   enabled.
3. **A Stripe account for Camfront LLC** with **Connect enabled**
   (platform account), and in the Stripe dashboard:
   - Connect platform settings: platform name/branding shown during
     association onboarding, and the required capabilities
     (card_payments, transfers, US bank-account ACH) — the code
     requests them per account; the platform profile itself is an
     owner/dashboard task.
   - A **Connect webhook endpoint** pointing at
     `https://<deployed-app>/api/stripe/webhook`, subscribed to
     payment_intent.*, checkout.session.completed, charge.refunded,
     and account.updated events; its signing secret →
     `STRIPE_CONNECT_WEBHOOK_SECRET`.
   - **Platform billing (Stage 2):** two recurring Prices on the
     platform account — $39/month and $468/year — with their ids in
     `STRIPE_PRICE_ID_MONTHLY` / `STRIPE_PRICE_ID_ANNUAL` (without
     them the billing code stays inert and pilots run free); a second
     webhook endpoint ("Your account" scope) on the same
     `/api/stripe/webhook` URL, subscribed to
     customer.subscription.created/updated/deleted, invoice.paid, and
     invoice.payment_failed; its signing secret → `STRIPE_WEBHOOK_SECRET`.
     Also enable the Stripe **customer portal** (Settings → Billing →
     Customer portal) so the Billing page's portal link works.
   - **Founding Board onboarding (founder does this in Stripe):** the
     first founding checkout creates the coupon `founding-board`
     (100% off, 3 months) and the promotion code `FOUNDINGBOARD`
     automatically via `ensureFoundingPromotion` — or create them by
     hand in the dashboard (Products → Coupons) with the same ids. A
     founding board then either types `FOUNDINGBOARD` in the
     promo-code field at Stripe Checkout, or uses the Billing page's
     Founding Board checkout button, which applies the code plus a
     30-day trial automatically. Either way the board runs at $0 until
     the trial + free months end, then converts to the regular flat
     price unless cancelled in the portal.
   - Test-mode keys first: secret → `STRIPE_SECRET_KEY`, publishable →
     `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`. Live keys only at go-live,
     as a separate explicit decision.
4. **A Vercel project** linked to this repo with all env vars set
   (including `NEXT_PUBLIC_APP_URL` = the deployed origin), when
   deployment is approved — deployment is a separate, explicit step;
   nothing in Phases 1–2 deploys anything. The webhook endpoint must
   be publicly reachable for Stripe to deliver events.
5. **DNS for duesledger.com** pointed at the deployment, when the site
   is approved to go live.
6. Later: DuesLedger's own $39/mo platform billing is a *separate*
   Stripe product on the same platform account (Phase 3 — it is never
   taken out of dues money), and an email-sending setup for invites
   and payment notifications (Phase 2 follow-up / Phase 4).
