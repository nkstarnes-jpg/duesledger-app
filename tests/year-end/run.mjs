// Year-end roll-forward unit checks — imports the REAL
// src/lib/year-end.ts (Node's type stripping; the "@/…" alias and
// the supabase server module are swapped by loader.mjs) and feeds
// getYearEndData a fake supabase client over fixed ledger fixtures.
//
// The Cypress Bay fixture is the live board that exposed the old
// formula: payments were subtracted from the closing balance even
// though a payment settles a charge already counted in dues billed,
// so collections were double-counted and the page disagreed with
// the books. These checks pin the corrected roll-forward:
//   closing = opening + dues billed + late fees − expenses ± other
// with payments (and payment reversals) as a memo column only, and
// opening_balance entries counting as opening whenever posted.
//
// Run:  node run.mjs     (from this directory)

import { register } from "node:module";

register("./loader.mjs", import.meta.url);
const { getYearEndData } = await import("../../src/lib/year-end.ts");

const results = [];
function check(name, cond, evidence) {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}\n      ${evidence}`);
}

// A minimal PostgREST-shaped fake: from(table).select()…filters…
// then awaited (list) or .maybeSingle(). Only the operators
// getYearEndData and getChargeBalances use are implemented.
const OPS = {
  eq: (row, col, val) => row[col] === val,
  lt: (row, col, val) => row[col] < val,
  lte: (row, col, val) => row[col] <= val,
  gte: (row, col, val) => row[col] >= val,
  is: (row, col, val) => row[col] === val,
  in: (row, col, val) => val.includes(row[col]),
};
function fakeClient(tables) {
  return {
    from(table) {
      const filters = [];
      const apply = () =>
        (tables[table] ?? []).filter((row) =>
          filters.every(([op, col, val]) => OPS[op](row, col, val)),
        );
      const builder = {
        select: () => builder,
        eq: (c, v) => (filters.push(["eq", c, v]), builder),
        lt: (c, v) => (filters.push(["lt", c, v]), builder),
        lte: (c, v) => (filters.push(["lte", c, v]), builder),
        gte: (c, v) => (filters.push(["gte", c, v]), builder),
        is: (c, v) => (filters.push(["is", c, v]), builder),
        in: (c, v) => (filters.push(["in", c, v]), builder),
        order: () => builder,
        limit: () => builder,
        maybeSingle: async () => ({ data: apply()[0] ?? null }),
        then: (resolve, reject) =>
          Promise.resolve({ data: apply() }).then(resolve, reject),
      };
      return builder;
    },
  };
}

let seq = 0;
const entry = (fund_id, entry_type, amount, created_at, extra = {}) => ({
  id: `e${++seq}`,
  association_id: "assoc-1",
  fund_id,
  entry_type,
  amount,
  created_at,
  reverses_entry_id: null,
  ...extra,
});
const baseTables = (funds, ledger_entries) => ({
  associations: [
    { id: "assoc-1", display_name: "Fixture Association", legal_name: "Fixture" },
  ],
  funds,
  ledger_entries,
  expenses: [],
  association_reserve_status: [],
  charges: [],
});
const fund = (id, name, fund_type) => ({
  id,
  association_id: "assoc-1",
  name,
  fund_type,
});

// --- Cypress Bay (the live fixture from the bug report) ----------
// Operating: opening_balance +6,200 · dues_charge +12,000 ·
// late_fee +125 · payment −11,000 · expense −3,570.
// Reserve: opening_balance +18,400 · dues_charge +3,000 ·
// payment −2,750. The opening balances were posted in December
// (setup day) — inside the year — which is exactly what the old
// created_at bucketing got wrong.
{
  const funds = [
    fund("f-op", "Operating", "operating"),
    fund("f-res", "Reserve", "reserve"),
  ];
  const entries = [
    entry("f-op", "opening_balance", 6200, "2026-12-19T00:00:00.000Z"),
    entry("f-op", "dues_charge", 12000, "2026-12-01T00:00:00.000Z"),
    entry("f-op", "late_fee", 125, "2026-12-11T00:00:00.000Z"),
    entry("f-op", "payment", -11000, "2026-12-05T00:00:00.000Z"),
    entry("f-op", "expense", -3570, "2026-12-07T00:00:00.000Z"),
    entry("f-res", "opening_balance", 18400, "2026-12-19T00:00:00.000Z"),
    entry("f-res", "dues_charge", 3000, "2026-12-01T00:00:00.000Z"),
    entry("f-res", "payment", -2750, "2026-12-05T00:00:00.000Z"),
  ];
  const data = await getYearEndData(
    fakeClient(baseTables(funds, entries)),
    "assoc-1",
    2026,
  );
  const op = data.funds.find((f) => f.fundId === "f-op");
  const res = data.funds.find((f) => f.fundId === "f-res");
  check(
    "Cypress Bay: Operating opens at $6,200 (opening_balance counts whenever posted)",
    op.opening === 6200,
    `opening=${op.opening}`,
  );
  check(
    "Cypress Bay: Operating closes at $14,755 (cash $13,630 + owed $1,125)",
    op.closing === 14755,
    `closing=${op.closing}`,
  );
  check(
    "Cypress Bay: Reserve opens at $18,400",
    res.opening === 18400,
    `opening=${res.opening}`,
  );
  check(
    "Cypress Bay: Reserve closes at $21,400 (cash $21,150 + owed $250)",
    res.closing === 21400,
    `closing=${res.closing}`,
  );
  check(
    "Cypress Bay: collected is a memo — Operating $11,000, Reserve $2,750",
    op.paymentsCollected === 11000 && res.paymentsCollected === 2750,
    `op=${op.paymentsCollected} res=${res.paymentsCollected}`,
  );
  check(
    "Cypress Bay: totals close at $36,155",
    data.totals.closing === 36155 && data.totals.opening === 24600,
    `closing=${data.totals.closing} opening=${data.totals.opening}`,
  );
}

// --- Bill $100, collect $100 → the fund holds $100, not $0 -------
{
  const funds = [fund("f-1", "Operating", "operating")];
  const entries = [
    entry("f-1", "opening_balance", 50, "2025-06-01T00:00:00.000Z"),
    entry("f-1", "dues_charge", 100, "2026-03-01T00:00:00.000Z"),
    entry("f-1", "payment", -100, "2026-03-05T00:00:00.000Z"),
  ];
  const data = await getYearEndData(
    fakeClient(baseTables(funds, entries)),
    "assoc-1",
    2026,
  );
  const row = data.funds[0];
  check(
    "bill $100 / collect $100: closes at $150 with last year's $50 opening (not $50, not $0)",
    row.opening === 50 && row.closing === 150 && row.paymentsCollected === 100,
    `opening=${row.opening} closing=${row.closing} collected=${row.paymentsCollected}`,
  );
}

// --- A reversed payment: closing unmoved, collected memo drops ---
{
  const funds = [fund("f-1", "Operating", "operating")];
  const pay = entry("f-1", "payment", -100, "2026-03-05T00:00:00.000Z");
  const entries = [
    entry("f-1", "dues_charge", 100, "2026-03-01T00:00:00.000Z"),
    pay,
    entry("f-1", "reversal", 100, "2026-03-09T00:00:00.000Z", {
      reverses_entry_id: pay.id,
    }),
  ];
  const data = await getYearEndData(
    fakeClient(baseTables(funds, entries)),
    "assoc-1",
    2026,
  );
  const row = data.funds[0];
  check(
    "payment reversal: closing stays $100 and the collected memo drops to $0",
    row.closing === 100 && row.paymentsCollected === 0 && row.other === 0,
    `closing=${row.closing} collected=${row.paymentsCollected} other=${row.other}`,
  );
}

// --- A reversed charge reduces the closing balance ----------------
{
  const funds = [fund("f-1", "Operating", "operating")];
  const charge = entry("f-1", "dues_charge", 100, "2026-03-01T00:00:00.000Z");
  const entries = [
    charge,
    entry("f-1", "reversal", -100, "2026-03-09T00:00:00.000Z", {
      reverses_entry_id: charge.id,
    }),
  ];
  const data = await getYearEndData(
    fakeClient(baseTables(funds, entries)),
    "assoc-1",
    2026,
  );
  const row = data.funds[0];
  check(
    "charge reversal: closing drops from $100 to $0 through the other column",
    row.closing === 0 && row.other === -100 && row.duesBilled === 100,
    `closing=${row.closing} other=${row.other} billed=${row.duesBilled}`,
  );
}

const failed = results.filter((r) => !r.pass);
console.log(
  `\n${results.length - failed.length}/${results.length} checks passed` +
    (failed.length ? ` — FAILED: ${failed.map((f) => f.name).join("; ")}` : ""),
);
process.exit(failed.length ? 1 : 0);
