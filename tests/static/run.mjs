// Static checks for the public sales demo — no database needed.
// Proves the /demo page exists, stays read-only (no forms, no server
// actions, no buttons to push), reads the product's real math through
// the service-role server client, and is linked from the homepage
// and reachable signed-out (middleware whitelist).
//
// Run:  node run.mjs     (from this directory)

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => readFileSync(join(appRoot, rel), "utf8");

const results = [];
function check(name, cond, evidence) {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}\n      ${evidence}`);
}

const demoPath = join(appRoot, "src/app/demo/page.tsx");
check("demo page exists at src/app/demo/page.tsx", existsSync(demoPath), demoPath);
const demo = existsSync(demoPath) ? read("src/app/demo/page.tsx") : "";

check(
  "demo page has no forms, buttons, or server actions (read-only)",
  demo.length > 0 &&
    !demo.includes("<form") &&
    !demo.includes("<button") &&
    !demo.includes('"use server"') &&
    !demo.includes(".bind("),
  "values only — the only links are the signup calls to action",
);

check(
  "demo page reads through the service-role server client",
  demo.includes("createServiceClient") &&
    demo.includes('from "@/lib/supabase/service"'),
  "RLS hides everything from a signed-out visitor without it",
);

check(
  "demo page uses the product's real math (cash view + charge balances)",
  demo.includes("fund_cash_balances") &&
    demo.includes("getChargeBalances") &&
    demo.includes("association_reserve_status"),
  "same sources as the board Home screen",
);

check(
  "demo page never imports the browser supabase client",
  !demo.includes("supabase/client"),
  "service-role key must never reach the browser",
);

const demoLibPath = join(appRoot, "src/lib/demo.ts");
check(
  "demo association id comes from NEXT_PUBLIC_DEMO_ASSOCIATION_ID with a fallback constant",
  existsSync(demoLibPath) &&
    read("src/lib/demo.ts").includes("NEXT_PUBLIC_DEMO_ASSOCIATION_ID") &&
    read("src/lib/demo.ts").includes("DEMO_ASSOCIATION_ID"),
  "parent sets the env var to the seeded id",
);

const landing = read("src/app/page.tsx");
const demoLinks = landing.split('href="/demo"').length - 1;
check(
  "homepage links to /demo from the hero and the pricing section",
  demoLinks >= 2,
  `${demoLinks} links to /demo on the landing page`,
);

check(
  "middleware lets signed-out visitors reach /demo",
  read("src/lib/supabase/middleware.ts").includes('"/demo"'),
  "without the whitelist the demo would bounce to /login",
);

const seedPath = join(appRoot, "scripts/seed-demo.mjs");
check(
  "seed script exists and posts money through the app's own RPCs",
  existsSync(seedPath) &&
    read("scripts/seed-demo.mjs").includes("generate_charges") &&
    read("scripts/seed-demo.mjs").includes("record_manual_payment") &&
    read("scripts/seed-demo.mjs").includes("close_association"),
  "idempotent: close + rebuild through the sanctioned paths",
);

const failed = results.filter((r) => !r.pass);
console.log(
  `\n${results.length - failed.length}/${results.length} checks passed` +
    (failed.length ? ` — FAILED: ${failed.map((f) => f.name).join("; ")}` : ""),
);
process.exit(failed.length ? 1 : 0);
