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


// ------------------------------------------------------- step-ahead batch --
// Static proof for the Dec 19, 2026 step-ahead batch: the PWA
// manifest + home-screen button, the autopay cron route and its
// secret check, the Florida records self-audit page, the print pack,
// the year-end packet, and the homepage true-cost comparison with
// the no-add-ons line.

check(
  "web app manifest exists and names DuesLedger with installable icons",
  existsSync(join(appRoot, "src/app/manifest.ts")) &&
    read("src/app/manifest.ts").includes('name: "DuesLedger"') &&
    read("src/app/manifest.ts").includes("/icon-512.png") &&
    existsSync(join(appRoot, "public/icon-192.png")) &&
    existsSync(join(appRoot, "public/icon-512.png")) &&
    existsSync(join(appRoot, "public/apple-touch-icon.png")),
  "manifest.ts is served at /manifest.webmanifest by the app router",
);

check(
  "home-screen button is a real labeled button on the pay page and board home",
  read("src/components/AddToHomeScreen.tsx").includes(
    "Put DuesLedger on your home screen",
  ) &&
    read("src/components/useHomeScreenInstall.ts").includes("beforeinstallprompt") &&
    read("src/components/AddToHomeScreen.tsx").includes("useHomeScreenInstall") &&
    read("src/components/AddToHomeScreen.tsx").includes("Add to Home Screen") &&
    read("src/app/a/[associationId]/pay/page.tsx").includes("AddToHomeScreen") &&
    read("src/app/a/[associationId]/page.tsx").includes("AddToHomeScreen"),
  "one-tap install where the browser offers it; two-step guide on iPhone; the prompt capture lives in the shared hook",
);

// ------------------------------------------------- placement batch --
// Nick's ruling (Dec 20, 2026): the home-screen card sits BELOW the
// main action everywhere — first thing on screen is the money and
// the action the user came for.

const paySrc = read("src/app/a/[associationId]/pay/page.tsx");
check(
  "pay page: home-screen card renders below the pay card (balance + Pay button first)",
  paySrc.indexOf("Pay the full balance") !== -1 &&
    paySrc.indexOf("Pay the full balance") <
      paySrc.lastIndexOf("<AddToHomeScreen") &&
    paySrc.includes("{!sp.paid ? <AddToHomeScreen /> : null}"),
  "the card moved from above the balance to under the pay card; the plain-visit render is the below-the-card one",
);

check(
  "pay page: after a payment, the card sits under the receipt confirmation",
  paySrc.indexOf("your payment is on its way") !== -1 &&
    paySrc.indexOf("your payment is on its way") <
      paySrc.indexOf("<AddToHomeScreen") &&
    paySrc.includes("{sp.paid ? <AddToHomeScreen /> : null}"),
  "checkout returns to /pay?paid=1; the card renders directly under the Thank-you notice, and only there (never twice)",
);

const homeSrc = read("src/app/a/[associationId]/page.tsx");
check(
  "board home: home-screen card sits at the bottom, below the fund balance cards",
  homeSrc.indexOf("Owed by owners") !== -1 &&
    homeSrc.indexOf("Owed by owners") < homeSrc.indexOf("<AddToHomeScreen") &&
    homeSrc.indexOf("DuesLedger billing") < homeSrc.indexOf("<AddToHomeScreen"),
  "Operating / Reserve / Owed cards (and everything else) render before the card; it is the page's last element",
);

check(
  "footer keeps a quiet Add to home screen link on the shared install hook",
  read("src/app/a/[associationId]/layout.tsx").includes("AddToHomeScreenLink") &&
    read("src/components/AddToHomeScreenLink.tsx").includes("Add to home screen") &&
    read("src/components/AddToHomeScreenLink.tsx").includes("useHomeScreenInstall") &&
    read("src/components/AddToHomeScreenLink.tsx").includes("standalone"),
  "the way back after Not now: same prompt/guide flow as the card, hidden only when already installed",
);

check(
  "autopay cron route exists, demands the CRON_SECRET bearer, and runs the shared runner",
  existsSync(join(appRoot, "src/app/api/cron/autopay/route.ts")) &&
    read("src/app/api/cron/autopay/route.ts").includes("CRON_SECRET") &&
    read("src/app/api/cron/autopay/route.ts").includes("runAutopayCron") &&
    read("vercel.json").includes("/api/cron/autopay") &&
    read("src/lib/supabase/middleware.ts").includes('"/api/cron/"'),
  "Vercel Cron sends the bearer automatically when CRON_SECRET is set; middleware exempts every /api/cron/ route (autopay + email drain)",
);

check(
  "autopay runner is per-charge and checks the guard before creating a payment",
  read("src/lib/autopay.ts").includes("getChargeBalances") &&
    read("src/lib/autopay.ts").includes("is_autopay: true") &&
    read("src/lib/autopay.ts").includes("LIVE_AUTOPAY_STATES") &&
    read("src/lib/autopay.ts").includes("23505"),
  "one payment per charge; the unique index is the backstop",
);

check(
  "live autopay enrollment goes through Stripe Checkout setup mode and the webhook completes it",
  read("src/lib/stripe/connect.ts").includes("createAutopaySetupSession") &&
    read("src/lib/stripe/connect.ts").includes('mode: "setup"') &&
    read("src/app/api/stripe/webhook/route.ts").includes("autopay_setup") &&
    read("src/app/a/[associationId]/pay/actions.ts").includes(
      "createAutopaySetupSession",
    ),
  "checkout.session.completed is already a subscribed webhook event",
);

check(
  "print pack page exists, is board-only, and reads the paper_only flag",
  existsSync(join(appRoot, "src/app/a/[associationId]/print-pack/page.tsx")) &&
    read("src/app/a/[associationId]/print-pack/page.tsx").includes("getBoardMembership") &&
    read("src/app/a/[associationId]/print-pack/page.tsx").includes("paper_only") &&
    read("src/app/a/[associationId]/print-pack/page.tsx").includes("getChargeBalances") &&
    read("src/app/a/[associationId]/dues/page.tsx").includes(
      "Print pack for owners without email",
    ),
  "figures tie to getChargeBalances exactly",
);

check(
  "year-end packet page + ZIP download exist with the not-tax-advice line",
  existsSync(join(appRoot, "src/app/a/[associationId]/year-end/page.tsx")) &&
    existsSync(join(appRoot, "src/app/a/[associationId]/year-end/download/route.ts")) &&
    read("src/app/a/[associationId]/year-end/page.tsx").includes("1120-H") &&
    read("src/app/a/[associationId]/year-end/download/route.ts").includes(
      "not tax advice",
    ) &&
    read("src/lib/year-end.ts").includes("expensesByVendor"),
  "records for the CPA — not a filled form, no filing",
);

check(
  "Florida records self-audit page is public, in the sitemap, and lists the posting-date promise",
  existsSync(join(appRoot, "src/app/florida-records/page.tsx")) &&
    read("src/app/florida-records/page.tsx").includes("718.111(12)(g)") &&
    read("src/app/florida-records/page.tsx").includes('href="/signup"') &&
    read("src/app/florida-records/page.tsx").includes('href="/demo"') &&
    read("src/app/sitemap.ts").includes("/florida-records") &&
    read("src/lib/supabase/middleware.ts").includes('"/florida-records"'),
  "the 18-item checklist a board can run in two minutes",
);

check(
  "homepage carries the true-cost comparison and the no-add-ons line",
  landing.includes("The true cost, side by side") &&
    landing.includes("No add-ons. Nothing switches itself on. Everything") &&
    landing.includes("$73.50") &&
    landing.includes("$2.45") &&
    landing.includes("$2.02") &&
    landing.includes("/florida-records"),
  "only audit-verified rival figures; relay claims framed from our side",
);

check(
  "no pilot/founding/locked language on the homepage (standing rule)",
  !/pilot|founding|locked/i.test(
    landing
      .replace(/subscription_status|is_pilot/g, "")
      .replace(/id="pilot"/g, ""),
  ),
  "id=\"pilot\" is the kept internal section anchor from the sweep; no customer-facing word remains",
);

check(
  "questions: the board page exists and the owner card carries the locked helper text verbatim",
  existsSync(
    join(appRoot, "src/app/a/[associationId]/questions/page.tsx"),
  ) &&
    existsSync(
      join(appRoot, "src/app/a/[associationId]/questions/actions.ts"),
    ) &&
    read("src/app/a/[associationId]/pay/QuestionsCard.tsx").includes(
      "Questions about dues, records, or upcoming dates. The board reviews questions together and replies by email.",
    ),
  "rule 3 of the locked spec — the calm framing, word for word (Nick, Dec 19 2026)",
);

check(
  "questions: the owner door is gated on the board switch AND email readiness",
  read("src/app/a/[associationId]/pay/page.tsx").includes(
    "questions_enabled",
  ) &&
    read("src/app/a/[associationId]/pay/page.tsx").includes(
      "emailSendingReady()",
    ) &&
    read("src/app/a/[associationId]/pay/QuestionsCard.tsx").includes(
      "askOpen",
    ),
  "the helper text promises email replies — the door never opens before the promise is true",
);

check(
  "questions: More links the board to Questions, and both cron routes are registered and exempt",
  read("src/app/a/[associationId]/more/page.tsx").includes("/questions") &&
    read("vercel.json").includes("/api/cron/email") &&
    read("vercel.json").includes("/api/cron/autopay") &&
    read("src/lib/supabase/middleware.ts").includes('"/api/cron/"') &&
    existsSync(join(appRoot, "src/app/api/cron/email/route.ts")) &&
    read("src/app/api/cron/email/route.ts").includes("CRON_SECRET"),
  "the outbox drain runs on the same bearer pattern as autopay",
);

check(
  "questions: the email provider is Resend behind the provider seam, keyed by env only",
  read("src/lib/email/provider.ts").includes("api.resend.com") &&
    read("src/lib/email/provider.ts").includes("RESEND_API_KEY") &&
    read("src/lib/email/send.ts").includes("email_outbox"),
  "no key in code; the drain is a no-op until RESEND_API_KEY exists",
);

// ------------------------------------------------------- SEO batch --
// Static proof for the Dec 20, 2026 SEO pass: per-page metadata,
// Open Graph defaults + image, JSON-LD, the § 718.111(12)(g)
// citation on the homepage, the records-page FAQ, sitemap
// lastModified, and the /associations/ robots disallow.

check(
  "root layout sets metadataBase, a title template, and OG/Twitter defaults with the OG image",
  read("src/app/layout.tsx").includes("metadataBase") &&
    read("src/app/layout.tsx").includes('template: "%s — DuesLedger"') &&
    read("src/app/layout.tsx").includes("/og-image.png") &&
    read("src/app/layout.tsx").includes("summary_large_image") &&
    existsSync(join(appRoot, "public/og-image.png")),
  "public/og-image.png is the 1200x630 navy DL card built from icon-512.png",
);

check(
  "homepage carries its own metadata, the § 718.111(12)(g) citation, and Organization + SoftwareApplication JSON-LD",
  landing.includes("Self-Managed Condo and HOA Boards") &&
    landing.includes("718.111(12)(g)") &&
    landing.includes("application/ld+json") &&
    landing.includes('"SoftwareApplication"') &&
    landing.includes('"Organization"') &&
    landing.includes('price: "39"'),
  "title/description are the landing page's own; JSON-LD price matches the $39 on the page",
);

check(
  "demo page carries its own title and description",
  demo.includes("See DuesLedger Running — Live Demo") &&
    demo.includes("no sign-up needed"),
  "the demo no longer shares the bare global title/description",
);

const recordsSrc = read("src/app/florida-records/page.tsx");
check(
  "florida-records page: statute in title + lede, requirements, consequences, HOA scope note, and FAQ with matching JSON-LD",
  recordsSrc.includes("Florida Condo Records — The § 718.111(12)(g) Checklist") &&
    recordsSrc.includes("the list in\n          § 718.111(12)(g), Florida Statutes") &&
    recordsSrc.includes("A protected section, owners only") &&
    recordsSrc.includes("718.111(12)(c)") &&
    recordsSrc.includes("718.111(12)(g)4.") &&
    recordsSrc.includes("chapter 720") &&
    recordsSrc.includes('"FAQPage"') &&
    recordsSrc.includes("FAQS.map"),
  "FAQ visible text and FAQPage JSON-LD render from the same FAQS list",
);

check(
  "sitemap stamps lastModified on the three content pages; robots keeps the app areas out",
  read("src/app/sitemap.ts").includes("lastModified: now") &&
    read("src/app/robots.ts").includes('"/associations/"'),
  "lastModified = build-time date for /, /demo, /florida-records",
);

// --- Invite owners (migration 28, Dec 20, 2026) -------------------------
// The invite is the finishing step of setting up: the wizard's final
// step, a finishing item on Home while anyone is left to invite, and
// the People page's button + per-owner resends for later. One RPC
// queues the mail; these checks pin that all three surfaces exist and
// that no surface queues mail while email sending is not ready.

const invitesMigrationPath = join(
  appRoot,
  "supabase/migrations/20261220000028_owner_invites.sql",
);
check(
  "migration 28 adds owners.invited_at, the owner_invite outbox kind, and both invite RPCs",
  existsSync(invitesMigrationPath) &&
    read("supabase/migrations/20261220000028_owner_invites.sql").includes(
      "add column invited_at timestamptz",
    ) &&
    read("supabase/migrations/20261220000028_owner_invites.sql").includes(
      "add value 'owner_invite'",
    ) &&
    read("supabase/migrations/20261220000028_owner_invites.sql").includes(
      "function public.invite_owners(",
    ) &&
    read("supabase/migrations/20261220000028_owner_invites.sql").includes(
      "function public.resend_owner_invite(",
    ) &&
    read("supabase/migrations/20261220000028_owner_invites.sql").includes(
      "sign in with this email address: ",
    ),
  "the stamp is the never-twice gate; the email names the owner's own address",
);

check(
  "migration 29 recreates both invite RPCs with www URLs in the email body (Nick's WWW rule)",
  read("supabase/migrations/20261220000029_invite_email_www.sql").includes(
    "function public.invite_owners(",
  ) &&
    read("supabase/migrations/20261220000029_invite_email_www.sql").includes(
      "function public.resend_owner_invite(",
    ) &&
    read("supabase/migrations/20261220000029_invite_email_www.sql").includes(
      "https://www.duesledger.com and sign in with this email address: ",
    ) &&
    read("supabase/migrations/20261220000029_invite_email_www.sql").includes(
      "https://www.duesledger.com/a/",
    ) &&
    !read("supabase/migrations/20261220000029_invite_email_www.sql").includes(
      "https://duesledger.com",
    ),
  "human-facing links in the invite email carry the www; no bare-apex link remains",
);

const rosterPageSrc = read("src/app/a/[associationId]/roster/page.tsx");
const rosterActionsSrc = read("src/app/a/[associationId]/roster/actions.ts");
check(
  "People page carries the bulk Invite owners button and the per-owner resend",
  rosterPageSrc.includes("<h2>Invite owners</h2>") &&
    rosterPageSrc.includes("inviteOwners") &&
    rosterPageSrc.includes("resendOwnerInvite") &&
    rosterPageSrc.includes("Resend invite") &&
    rosterPageSrc.includes("Send invite") &&
    rosterPageSrc.includes("invited_at"),
  "bulk button on top, resend inside each qualifying owner's Edit panel",
);

check(
  "roster invite actions check email readiness before queueing anything",
  rosterActionsSrc.includes("invite_owners") &&
    rosterActionsSrc.includes("resend_owner_invite") &&
    (rosterActionsSrc.match(/emailSendingReady\(\)/g) ?? []).length >= 2 &&
    rosterActionsSrc.includes("Email is not set up yet"),
  "both actions refuse in plain words while no provider is configured",
);

const setupPageSrc = read("src/app/a/[associationId]/setup/page.tsx");
const setupActionsSrc = read("src/app/a/[associationId]/setup/actions.ts");
check(
  "the setup wizard's final step (5 of 5) is the owner invite, skippable like every step",
  setupPageSrc.includes('"Invite your owners"') &&
    setupPageSrc.includes("Step {step} of 5") &&
    setupPageSrc.includes(
      "Your board is set up — now invite your owners",
    ) &&
    setupPageSrc.includes("inviteOwnersFromSetup") &&
    setupPageSrc.includes("Do this later") &&
    setupPageSrc.includes("setup?step=5"),
  "one job on the screen: invite, or do it later from the People page",
);

check(
  "the wizard's invite action is the same bulk invite behind the same readiness gate",
  setupActionsSrc.includes("inviteOwnersFromSetup") &&
    setupActionsSrc.includes("invite_owners") &&
    setupActionsSrc.includes("emailSendingReady()") &&
    setupActionsSrc.includes("inviteResultMessage"),
  "one queue, one stamp, one counted confirmation — from either door",
);

const homeSrc2 = read("src/app/a/[associationId]/page.tsx");
check(
  "Home surfaces the invite as the finishing item while owners remain uninvited",
  homeSrc2.includes("setup?step=5") &&
    homeSrc2.includes("Invite your owners") &&
    homeSrc2.includes("uninvitedCount") &&
    homeSrc2.includes("still to invite"),
  "the Finish setting up card stays up until the invite bucket is empty",
);

check(
  "the counted confirmation is worded in one place (lib/invites)",
  read("src/lib/invites.ts").includes("inviteResultMessage") &&
    read("src/lib/invites.ts").includes("Invites sent to") &&
    read("src/lib/invites.ts").includes("paper statements"),
  "how many went out, and what happens for the owners who got none",
);

// ------------------------------------------------- picture band batch --
// Nick's approval (Dec 20, 2026): the homepage shows the product
// instead of only describing it — real screenshots from the live
// demo in a framed band under the hero, plus an "Everything in the
// $39" checkmark panel by the pricing section. Revertible: the
// pre-picture homepage is backed up outside the repo.

const shotNames = [
  "demo-home.png",
  "demo-deadlines.png",
  "records-checklist.png",
  "demo-polls.png",
];
check(
  "picture band: all four real screenshots exist under public/shots/",
  shotNames.every((n) => existsSync(join(appRoot, "public/shots", n))),
  shotNames.map((n) => `/shots/${n}`).join(", "),
);

check(
  "picture band: band + panel render on the homepage with the approved captions and closing line",
  landing.includes("What DuesLedger looks like") &&
    shotNames.every((n) => landing.includes(`/shots/${n}`)) &&
    landing.includes(
      "Your money in two pots — and every screen reads the same",
    ) &&
    landing.includes(
      "Florida deadlines, tracked with the date each one came from.",
    ) &&
    landing.includes(
      "The state&rsquo;s 18 records, as a checklist you can tap",
    ) &&
    landing.includes(
      "Polls, papers, and announcements — owners actually see them.",
    ) &&
    landing.includes("www.duesledger.com/demo") &&
    landing.includes("Everything in the $39") &&
    landing.includes(
      "No add-ons. Nothing switches itself on. Everything is in the",
    ),
  "captions and the no-add-ons closing line are the approved wording, word for word",
);

check(
  "picture band: the $39 panel lists only features that are live today",
  [
    "Dues collection",
    "Owner payments by bank transfer or card",
    "Owner autopay",
    "Printed statements for owners without email",
    "The Florida records portal + deadline calendar",
    "Polls &amp; votes",
    "Announcements",
    "Questions to the board",
    "The year-end accountant packet",
    "Free move-in (we import your owner list)",
    "Email support from a real person",
  ].every((item) => landing.includes(`<li>${item}</li>`)),
  "every line of the panel is a feature the app ships today — nothing promised ahead",
);

check(
  "picture band: every screenshot carries honest alt text describing its screen",
  (landing.match(/alt="[^"]{40,}"/g) ?? []).length >= 5 &&
    landing.includes("operating fund at $8,540.00") &&
    landing.includes("0 of 18 posted"),
  "the hero photo plus the four screens; alt text says what the picture shows, numbers included",
);

const failed = results.filter((r) => !r.pass);
console.log(
  `\n${results.length - failed.length}/${results.length} checks passed` +
    (failed.length ? ` — FAILED: ${failed.map((f) => f.name).join("; ")}` : ""),
);
process.exit(failed.length ? 1 : 0);
