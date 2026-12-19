// Fee-quote unit checks — imports the REAL src/lib/stripe/fees.ts
// (Node's type stripping; fees.ts deliberately uses only erasable
// TypeScript syntax). Proves the pass-through quotes match what
// Stripe actually charges on the resulting total, including the ACH
// $5 cap and the card 2.9% + $0.30, so a payer is never under- or
// over-charged by the gross-up.
//
// Run:  node run.mjs     (from this directory)

import {
  achFeeForTotalCents,
  cardFeeForTotalCents,
  quotePayment,
} from "../../src/lib/stripe/fees.ts";

const results = [];
function check(name, cond, evidence) {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}\n      ${evidence}`);
}

// For every quote: total - fee(total) must cover the dues exactly-ish
// (never less), and the fee on the payment record must equal Stripe's
// fee on the total.
for (const dues of [100, 25000, 25202, 99999, 100000, 123456]) {
  const q = quotePayment(dues, "ach");
  check(
    `ACH quote for $${(dues / 100).toFixed(2)} dues covers dues after Stripe's fee`,
    q.totalCents - achFeeForTotalCents(q.totalCents) >= dues &&
      q.feeCents === achFeeForTotalCents(q.totalCents),
    `total=${q.totalCents} fee=${q.feeCents}`,
  );
}
for (const dues of [100, 25000, 50000, 123456]) {
  const q = quotePayment(dues, "card");
  check(
    `card quote for $${(dues / 100).toFixed(2)} dues covers dues after Stripe's fee`,
    q.totalCents - cardFeeForTotalCents(q.totalCents) >= dues &&
      q.feeCents === cardFeeForTotalCents(q.totalCents),
    `total=${q.totalCents} fee=${q.feeCents}`,
  );
}

// The known seed case: $250.00 dues by ACH -> fee $2.02, total $252.02
// (0.8% of 25202 = 201.6 -> 202; 25202 - 202 = 25000 exactly).
const seed = quotePayment(25000, "ach");
check(
  "$250 ACH quote is exactly $252.02 total / $2.02 fee",
  seed.totalCents === 25202 && seed.feeCents === 202,
  JSON.stringify(seed),
);

// ACH cap: a $10,000 dues payment must carry a $5.00 fee, not $80.
const big = quotePayment(1000000, "ach");
check(
  "ACH fee is capped at $5.00 on a $10,000 payment",
  big.feeCents === 500 && big.totalCents === 1000500,
  `fee=${big.feeCents} total=${big.totalCents}`,
);

// Disclosure text always names the fee and the total.
check(
  "disclosure names the fee and the total charged",
  seed.disclosure.includes("$2.02") && seed.disclosure.includes("$252.02"),
  seed.disclosure,
);

const failed = results.filter((r) => !r.pass);
console.log(
  `\n${results.length - failed.length}/${results.length} checks passed` +
    (failed.length ? ` — FAILED: ${failed.map((f) => f.name).join("; ")}` : ""),
);
process.exit(failed.length ? 1 : 0);
