#!/usr/bin/env node
// DuesLedger — seed the public sales demo association (Palmetto Dunes).
//
// Creates the fictional association the /demo page renders, with
// deterministic data, and prints the association id at the end (the
// parent deploy puts it in NEXT_PUBLIC_DEMO_ASSOCIATION_ID).
//
// IDEMPOTENT: run it as many times as you like. If a Palmetto Dunes
// association already exists for the demo treasurer, it is closed
// through the app's own close_association RPC (the sanctioned
// teardown — it deletes every child row) and rebuilt from scratch.
// Nothing else in the database is touched: every lookup is scoped to
// the demo treasurer's memberships and the exact demo legal name.
//
// HOW EACH KIND OF DATA GETS IN — honestly, per type:
//   * Association + system funds — the app's create_association RPC,
//     called as a demo treasurer login (the RPC requires an
//     authenticated board member, so this script creates a demo-only
//     auth user, demo-treasurer@example.com, resets its password to a
//     fresh random value each run, and signs in with it; the password
//     is never printed or stored).
//   * Charges — the app's generate_charges RPC (previous + current
//     month), exactly as the Dues page posts them.
//   * Payments — the app's record_manual_payment RPC (paper checks),
//     so allocations and ledger postings are the real posting path.
//   * Late fees — the app's apply_late_fees RPC. Fees only post for
//     charges past their grace period, so on an early-month run the
//     five unpaid units owe dues only; the script says which.
//   * Expenses — the app's record_expense RPC.
//   * Building facts + deadlines — set_building_facts +
//     sync_compliance_deadlines RPCs, so the four Florida deadlines
//     are derived by the compliance engine, never hand-written.
//   * Units, owners, dues schedule, documents, reserve study +
//     components — direct service-role inserts. These tables have no
//     posting RPC (the app itself writes them through row inserts
//     behind RLS), and the values are plain roster/facts data.
//   * Reserve opening cash — ONE direct ledger insert:
//     an opening_balance entry with unit_id NULL for $16,500 into the
//     reserve fund. That is the money a real association has already
//     saved before it joins, and migration 24's cash rule counts
//     association-level opening balances as cash. Two months of dues
//     alone cannot honestly reach a five-figure reserve, so the demo
//     does not pretend they did. (Per-unit opening balances — what
//     the import wizard posts — are receivables, not cash, and are
//     deliberately NOT used here.)
//   * Ballots — direct inserts. cast_ballot requires each unit's
//     owner to be signed in as themselves; seeding 23 owner logins to
//     cast fictional ballots would create 23 stray auth accounts.
//     The rows satisfy the same one-ballot-per-unit constraint and
//     the demo counts them exactly as get_vote_results would.
//   * Documents — metadata rows only, no storage files: the demo
//     page lists titles and never links a download.
//
// THE NUMBERS (so the parent can sanity-check the demo page):
//   36 units × $275/mo ($220 operating / $55 reserve), $25 late fee
//   after 10 days. Previous month: all 36 paid. This month: 31 paid,
//   units 132–136 unpaid. Operating cash = 36×220 + 31×220 − expenses
//   ($1,850 landscaping + $3,900 insurance + $450 pool = $6,200)
//   = $8,540. Reserve cash = $16,500 opening + 36×55 + 31×55
//   = $20,185. Study calls for $37,500 → 53.83% funded.
//   Owed by owners = 5 × $275 = $1,375 (plus $125 of late fees when
//   the run happens after the grace period).
//
// Usage:
//   NEXT_PUBLIC_SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
//     node scripts/seed-demo.mjs

import { randomBytes } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !serviceKey) {
  console.error(
    "Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.",
  );
  process.exit(2);
}

const LEGAL_NAME = "Palmetto Dunes Condominium Association, Inc.";
const DISPLAY_NAME = "Palmetto Dunes Condominium Association (Demo)";
const TREASURER_EMAIL = "demo-treasurer@example.com";

const admin = createClient(url, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

function die(step, error) {
  console.error(`FAILED at ${step}:`, error?.message ?? error);
  process.exit(1);
}

// 36 fictional owners. Any resemblance is the phone book's fault.
const OWNER_NAMES = [
  "Marjorie Ellison", "Walter Briggs", "Dolores Fenn", "Harold Pruitt",
  "Sandra Kellerman", "George Antonakos", "Ruth Silverman", "Frank Delgado",
  "Betty Kowalski", "Arthur Lindqvist", "Grace Tomlinson", "Henry Okafor",
  "Mildred Castellano", "Joseph Baranski", "Evelyn Hartshorn", "Raymond Pyle",
  "Constance Ruiz", "Donald Fickett", "Lorraine Beaumont", "Stanley Krajewski",
  "Phyllis Andreadis", "Eugene Moreau", "Virginia Solberg", "Chester Wilbanks",
  "Harriet Lindgren", "Oscar Petrakis", "Joanne Featherstone", "Leonard Bischoff",
  "Carmen Villar", "Gilbert Ashford", "Norma Delvecchio", "Russell Hartigan",
  "Thelma Katsaros", "Irving Blumenthal", "Rose Santangelo", "Victor Anselmo",
];

function monthPeriod(offset) {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth() + offset, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

async function main() {
  // --- 1. Demo treasurer login (created once, password reset per run)
  if (!process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
    // signInWithPassword needs the anon key as the API key.
    die("config", new Error("NEXT_PUBLIC_SUPABASE_ANON_KEY must also be set"));
  }
  const password = randomBytes(24).toString("hex");
  let treasurer;
  for (let page = 1; page <= 10 && !treasurer; page++) {
    const { data: listed, error: listErr } = await admin.auth.admin.listUsers({
      page,
      perPage: 200,
    });
    if (listErr) die("list users", listErr);
    treasurer = listed.users.find((u) => u.email === TREASURER_EMAIL);
    if (listed.users.length < 200) break;
  }
  if (treasurer) {
    const { error } = await admin.auth.admin.updateUserById(treasurer.id, {
      password,
      email_confirm: true,
    });
    if (error) die("reset treasurer password", error);
  } else {
    const { data, error } = await admin.auth.admin.createUser({
      email: TREASURER_EMAIL,
      password,
      email_confirm: true,
      user_metadata: { full_name: "Demo Treasurer (fictional)" },
    });
    if (error) die("create treasurer", error);
    treasurer = data.user;
  }

  const userClient = createClient(url, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { error: signInErr } = await userClient.auth.signInWithPassword({
    email: TREASURER_EMAIL,
    password,
  });
  if (signInErr) die("treasurer sign-in", signInErr);

  // --- 2. Tear down a previous demo association, if one exists
  const { data: memberships, error: memErr } = await admin
    .from("memberships")
    .select("association_id, associations!inner(legal_name)")
    .eq("user_id", treasurer.id)
    .eq("associations.legal_name", LEGAL_NAME);
  if (memErr) die("find existing demo association", memErr);
  for (const m of memberships ?? []) {
    const { error } = await userClient.rpc("close_association", {
      p_association_id: m.association_id,
      p_confirmation_name: LEGAL_NAME,
    });
    if (error) die("close previous demo association", error);
    console.log(`closed previous demo association ${m.association_id}`);
  }

  // --- 3. Create the association (RPC makes the two system funds)
  const { data: assocId, error: createErr } = await userClient.rpc(
    "create_association",
    {
      p_legal_name: LEGAL_NAME,
      p_display_name: DISPLAY_NAME,
      p_association_type: "condo",
      p_address_line: "1200 Beneva Road",
      p_city: "Sarasota",
      p_state: "FL",
      p_zip: "34236",
      p_fiscal_year_start_month: 1,
    },
  );
  if (createErr) die("create_association", createErr);
  console.log(`created demo association ${assocId}`);

  const { data: funds, error: fundsErr } = await admin
    .from("funds")
    .select("id, fund_type")
    .eq("association_id", assocId)
    .eq("is_system", true);
  if (fundsErr) die("read funds", fundsErr);
  const operatingFund = funds.find((f) => f.fund_type === "operating");
  const reserveFund = funds.find((f) => f.fund_type === "reserve");

  // --- 4. Roster: 36 units + owners (direct inserts, natural keys)
  const unitRows = OWNER_NAMES.map((_, i) => ({
    association_id: assocId,
    unit_label: String(101 + i),
  }));
  const { data: units, error: unitsErr } = await admin
    .from("units")
    .insert(unitRows)
    .select("id, unit_label");
  if (unitsErr) die("insert units", unitsErr);
  const unitByLabel = new Map(units.map((u) => [u.unit_label, u.id]));

  const ownerRows = OWNER_NAMES.map((name, i) => ({
    association_id: assocId,
    unit_id: unitByLabel.get(String(101 + i)),
    display_name: name,
    email: `palmetto-owner-${101 + i}@example.com`,
    ownership_start: "2026-01-01",
  }));
  const { error: ownersErr } = await admin.from("owners").insert(ownerRows);
  if (ownersErr) die("insert owners", ownersErr);

  // --- 5. Dues schedule: $275/mo, $220 operating / $55 reserve,
  //        $25 late fee after 10 days (direct insert — no RPC exists)
  const { error: schedErr } = await admin.from("dues_schedules").insert({
    association_id: assocId,
    name: "2026 dues",
    amount_per_unit: 275,
    cadence: "monthly",
    operating_portion: 220,
    reserve_portion: 55,
    effective_from: `${new Date().getFullYear()}-01-01`,
    late_fee_rule: { grace_days: 10, fee_type: "flat", fee_amount: 25 },
  });
  if (schedErr) die("insert dues schedule", schedErr);

  // --- 6. Reserve opening cash (the one direct ledger insert — see
  //        the header comment for why this is the honest route)
  const { error: openingErr } = await admin.from("ledger_entries").insert({
    association_id: assocId,
    fund_id: reserveFund.id,
    unit_id: null,
    entry_type: "opening_balance",
    amount: 16500,
    memo: "Opening reserve cash — savings the association brought to DuesLedger",
    source_type: "seed",
    created_by_user_id: treasurer.id,
  });
  if (openingErr) die("insert opening reserve cash", openingErr);

  // --- 7. Charges for last month + this month (app RPC)
  const prevPeriod = monthPeriod(-1);
  const thisPeriod = monthPeriod(0);
  for (const period of [prevPeriod, thisPeriod]) {
    const { error } = await userClient.rpc("generate_charges", {
      p_association_id: assocId,
      p_period: period,
    });
    if (error) die(`generate_charges ${period}`, error);
  }

  const { data: charges, error: chargesErr } = await admin
    .from("charges")
    .select("id, unit_id, period")
    .eq("association_id", assocId);
  if (chargesErr) die("read charges", chargesErr);

  // --- 8. Payments (app RPC): everyone paid last month; this month
  //        units 132–136 have not paid yet
  const unpaidThisMonth = new Set(["132", "133", "134", "135", "136"]);
  const labelByUnit = new Map(units.map((u) => [u.id, u.unit_label]));
  let paymentsPosted = 0;
  for (const charge of charges) {
    const label = labelByUnit.get(charge.unit_id);
    if (charge.period === thisPeriod && unpaidThisMonth.has(label)) continue;
    const { error } = await userClient.rpc("record_manual_payment", {
      p_association_id: assocId,
      p_unit_id: charge.unit_id,
      p_charge_id: charge.id,
      p_method: "check",
      p_amount: 275,
      p_received_on: `${charge.period}-05`,
      p_memo: "Monthly dues — paper check (demo)",
      p_check_number: null,
    });
    if (error) die(`record payment for unit ${label} ${charge.period}`, error);
    paymentsPosted += 1;
  }
  console.log(`posted ${paymentsPosted} check payments`);

  // --- 9. Late fees (app RPC; posts only past the grace period)
  const { data: lateResult, error: lateErr } = await userClient.rpc(
    "apply_late_fees",
    { p_association_id: assocId },
  );
  if (lateErr) die("apply_late_fees", lateErr);
  console.log(
    `late fees: ${lateResult?.fees_posted ?? 0} posted` +
      ((lateResult?.fees_posted ?? 0) === 0
        ? " (grace period has not passed yet this month — the five unpaid units owe dues only until it does)"
        : ""),
  );

  // --- 10. Expenses (app RPC), all out of operating
  const expenses = [
    { amount: 1850, category: "landscaping", vendor: "Gulf Coast Grounds LLC", notes: "Monthly grounds contract" },
    { amount: 3900, category: "insurance", vendor: "Sunshine Mutual Insurance", notes: "Quarterly premium" },
    { amount: 450, category: "pool", vendor: "Clearwater Pool Service", notes: "Monthly pool service" },
  ];
  for (const e of expenses) {
    const { error } = await userClient.rpc("record_expense", {
      p_association_id: assocId,
      p_fund_id: operatingFund.id,
      p_amount: e.amount,
      p_category: e.category,
      p_vendor: e.vendor,
      p_expense_date: `${thisPeriod}-10`,
      p_notes: e.notes,
      p_receipt_document_id: null,
    });
    if (error) die(`record expense ${e.category}`, error);
  }

  // --- 11. Reserve study + components (direct inserts — facts, and
  //         the percent-funded view does the math)
  const { data: study, error: studyErr } = await admin
    .from("reserve_studies")
    .insert({
      association_id: assocId,
      study_type: "sirs",
      study_date: "2025-06-15",
      next_due_date: "2027-06-30",
      prepared_by: "Gulf Coast Reserve Analysts, LLC",
      created_by_user_id: treasurer.id,
    })
    .select("id")
    .single();
  if (studyErr) die("insert reserve study", studyErr);
  const { error: compErr } = await admin.from("reserve_components").insert([
    {
      association_id: assocId, study_id: study.id, name: "Roof replacement",
      useful_life_years: 20, remaining_life_years: 9,
      replacement_cost: 85000, required_balance: 28000, fund_id: reserveFund.id,
    },
    {
      association_id: assocId, study_id: study.id, name: "Paving & parking lot",
      useful_life_years: 15, remaining_life_years: 6,
      replacement_cost: 24000, required_balance: 9500, fund_id: reserveFund.id,
    },
  ]);
  if (compErr) die("insert reserve components", compErr);

  // --- 12. Building facts + compliance sync (app RPCs — the engine
  //         derives Budget adoption, State annual report, SIRS due,
  //         and Milestone inspection on its own)
  const { error: factsErr } = await userClient.rpc("set_building_facts", {
    p_association_id: assocId,
    p_stories: 3,
    p_verified: true,
    p_milestone_due: "2030-09-01",
  });
  if (factsErr) die("set_building_facts", factsErr);
  const { error: syncErr } = await userClient.rpc(
    "sync_compliance_deadlines",
    { p_association_id: assocId },
  );
  if (syncErr) die("sync_compliance_deadlines", syncErr);

  // --- 13. Documents owners can see (metadata rows only)
  const { error: docsErr } = await admin.from("documents").insert([
    { association_id: assocId, category: "bylaws", title: "Bylaws", visibility: "owners", redacted: true, redaction_attested_at: new Date().toISOString(), uploaded_by_user_id: treasurer.id },
    { association_id: assocId, category: "budget", title: "2026 Budget", visibility: "owners", redacted: true, redaction_attested_at: new Date().toISOString(), uploaded_by_user_id: treasurer.id },
    { association_id: assocId, category: "rules", title: "Rules & Regulations", visibility: "owners", redacted: true, redaction_attested_at: new Date().toISOString(), uploaded_by_user_id: treasurer.id },
  ]);
  if (docsErr) die("insert documents", docsErr);

  // --- 14. Polls (votes are rows; ballots are direct inserts — see
  //         the header comment)
  const { data: closedPoll, error: pollErr } = await admin
    .from("votes")
    .insert({
      association_id: assocId,
      question: "Paint the clubhouse blue?",
      description: "The board asked every unit. The clubhouse stays its current color unless a majority says otherwise.",
      options: ["Yes", "No"],
      status: "closed",
      closed_at: new Date().toISOString(),
      created_by_user_id: treasurer.id,
    })
    .select("id")
    .single();
  if (pollErr) die("insert closed poll", pollErr);
  const { data: openPoll, error: openPollErr } = await admin
    .from("votes")
    .insert({
      association_id: assocId,
      question: "Approve the 2027 landscaping contract?",
      description: "One more year with Gulf Coast Grounds at the same monthly price.",
      options: ["Yes", "No"],
      status: "open",
      opens_at: new Date(Date.now() - 2 * 86400000).toISOString(),
      created_by_user_id: treasurer.id,
    })
    .select("id")
    .single();
  if (openPollErr) die("insert open poll", openPollErr);

  const ballotRows = [];
  const sortedUnits = [...units].sort((a, b) =>
    a.unit_label.localeCompare(b.unit_label, undefined, { numeric: true }),
  );
  sortedUnits.slice(0, 14).forEach((u) =>
    ballotRows.push({ association_id: assocId, vote_id: closedPoll.id, unit_id: u.id, choice: "Yes", cast_by_user_id: treasurer.id }),
  );
  sortedUnits.slice(14, 23).forEach((u) =>
    ballotRows.push({ association_id: assocId, vote_id: closedPoll.id, unit_id: u.id, choice: "No", cast_by_user_id: treasurer.id }),
  );
  sortedUnits.slice(0, 3).forEach((u) =>
    ballotRows.push({ association_id: assocId, vote_id: openPoll.id, unit_id: u.id, choice: "Yes", cast_by_user_id: treasurer.id }),
  );
  sortedUnits.slice(3, 5).forEach((u) =>
    ballotRows.push({ association_id: assocId, vote_id: openPoll.id, unit_id: u.id, choice: "No", cast_by_user_id: treasurer.id }),
  );
  const { error: ballotsErr } = await admin.from("ballots").insert(ballotRows);
  if (ballotsErr) die("insert ballots", ballotsErr);

  console.log("");
  console.log("Demo seeded. Expected on /demo:");
  console.log("  Operating cash $8,540.00 · Reserve cash $20,185.00 (53.83% funded)");
  console.log("  Owed by owners $1,375.00 (+ $125.00 late fees after the grace period)");
  console.log("");
  console.log(`DEMO_ASSOCIATION_ID=${assocId}`);
  console.log(
    "Put that id in Vercel as NEXT_PUBLIC_DEMO_ASSOCIATION_ID (Production).",
  );
}

main().catch((e) => die("seed", e));
