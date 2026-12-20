import type { Metadata } from "next";
import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import type { Association, PendingBoardInvite } from "@/lib/types";
import { acceptInvite } from "@/app/invites/actions";
import PublicFooter from "@/components/PublicFooter";

export const metadata: Metadata = {
  title: {
    absolute:
      "DuesLedger — Dues, Records & Deadlines for Self-Managed Condo and HOA Boards",
  },
  description:
    "Dues collection, two-fund books, an owner-records portal, and a deadline calendar for self-managed Florida condo and HOA boards — $39/month flat.",
  alternates: { canonical: "https://duesledger.com" },
  openGraph: {
    title:
      "DuesLedger — Dues, Records & Deadlines for Self-Managed Condo and HOA Boards",
    description:
      "Dues collection, two-fund books, an owner-records portal, and a deadline calendar for self-managed Florida condo and HOA boards — $39/month flat.",
    url: "https://duesledger.com",
  },
  twitter: {
    title:
      "DuesLedger — Dues, Records & Deadlines for Self-Managed Condo and HOA Boards",
    description:
      "Dues collection, two-fund books, an owner-records portal, and a deadline calendar for self-managed Florida condo and HOA boards — $39/month flat.",
  },
};

// Structured data for the public landing page. Every claim here is a
// feature the app actually ships today, at the price on this page.
const LANDING_JSON_LD = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      "@id": "https://duesledger.com/#organization",
      name: "DuesLedger",
      url: "https://duesledger.com",
      logo: "https://duesledger.com/icon-512.png",
      email: "support@duesledger.com",
      description:
        "Dues, books, and deadlines for small self-managed condo and HOA boards.",
    },
    {
      "@type": "SoftwareApplication",
      name: "DuesLedger",
      applicationCategory: "BusinessApplication",
      operatingSystem: "Web",
      url: "https://duesledger.com",
      publisher: { "@id": "https://duesledger.com/#organization" },
      offers: { "@type": "Offer", price: "39", priceCurrency: "USD" },
      description:
        "Dues collection, two-fund books, an owner-records portal, and a deadline calendar for self-managed Florida condo and HOA boards — $39/month flat.",
      featureList: [
        "Online dues collection by bank payment, with automatic reminders",
        "Operating and reserve funds kept separate, with a percent-funded reserve view",
        "Owner-records portal with posting-date tracking",
        "Deadline calendar for the association's own dates",
        "Owner autopay",
        "Paper statements for owners without email",
        "Year-end packet for your CPA",
        "Full export of your records, any time",
      ],
    },
  ],
};

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; notice?: string }>;
}) {
  const { error, notice } = await searchParams;
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) return <LandingPage />;

  const { data } = await supabase
    .from("memberships")
    .select(
      "role, associations ( id, legal_name, display_name, association_type, city, state, unit_count, subscription_status )",
    )
    .eq("user_id", user.id)
    .order("created_at", { ascending: true });

  const rows = (data ?? []) as unknown as {
    role: string;
    associations: Association | null;
  }[];

  // Board invites addressed to this login's email. The match happens
  // inside the RPC, against the profile email — the client never
  // supplies an address to match.
  const { data: inviteData } = await supabase.rpc(
    "my_pending_board_invites",
  );
  const pendingInvites = (inviteData ?? []) as unknown as PendingBoardInvite[];

  return (
    <>
      <h1>My associations</h1>
      {error ? <div className="notice error">{error}</div> : null}
      {notice ? <div className="notice info">{notice}</div> : null}
      {pendingInvites.map((inv) => (
        <div className="card" key={inv.invite_id}>
          <h2 style={{ marginBottom: "0.25rem" }}>You&rsquo;ve been invited</h2>
          <p>
            You&rsquo;ve been invited to join{" "}
            <strong>{inv.association_name}</strong>&rsquo;s board as{" "}
            {inv.role.replace("_", " ")}.
          </p>
          <form action={acceptInvite.bind(null, inv.invite_id)}>
            <div className="btn-row">
              <button className="btn" type="submit">
                Accept — join this board
              </button>
            </div>
          </form>
          <p className="small muted">
            Only accept if you know this association and were expecting
            the invite.
          </p>
        </div>
      ))}
      {rows.length === 0 ? (
        <div className="card">
          <p>
            You are not on any association&rsquo;s board or roster yet. If you
            run a self-managed association, set it up — it takes a few
            minutes, and your two funds (Operating and Reserve) are created
            automatically.
          </p>
          <div className="btn-row">
            <Link className="btn" href="/associations/new">
              Set up an association
            </Link>
          </div>
        </div>
      ) : (
        <div className="grid">
          {rows.map(
            ({ role, associations: a }) =>
              a && (
                <div className="card" key={a.id}>
                  <h2 style={{ marginBottom: "0.25rem" }}>
                    <Link href={`/a/${a.id}`}>{a.display_name}</Link>
                  </h2>
                  <p className="muted small" style={{ marginTop: 0 }}>
                    {a.legal_name}
                    <br />
                    {a.city ? `${a.city}, ` : ""}
                    {a.state ?? ""} · {a.unit_count} unit
                    {a.unit_count === 1 ? "" : "s"} · your role:{" "}
                    {role.replace("_", " ")}
                  </p>
                  <div className="btn-row">
                    <Link className="btn secondary" href={`/a/${a.id}`}>
                      Open dashboard
                    </Link>
                  </div>
                </div>
              ),
          )}
        </div>
      )}
    </>
  );
}

function LandingPage() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(LANDING_JSON_LD),
        }}
      />
      {/* ============ HERO ============ */}
      <section className="lp-hero">
        <div className="lp-hero-photo">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/hero.webp"
            alt="A Florida condominium community at sunset — palm trees, a resort pool, and mid-rise condo buildings"
          />
          <div className="lp-hero-overlay">
            <span className="lp-hero-name">DuesLedger</span>
            <span className="lp-hero-tag">
              Dues, books, and deadlines — handled.
            </span>
          </div>
        </div>

        <div className="lp-hero-inner">
          <div>
            <p className="lp-eyebrow">
              For self-managed condo &amp; HOA boards
            </p>
            <h1 className="lp-h1">
              Collect dues online. Keep the funds separate. Stay ahead of the
              deadlines.
            </h1>
            <p className="lp-lede">
              DuesLedger is one plain tool for the volunteer board: monthly
              dues by bank payment, operating and reserve money that never get
              mixed, the owner-records portal Florida now requires — and a
              clean export, so the next treasurer never starts from a shoebox.
            </p>
            <div className="lp-actions">
              <Link className="btn lp-btn-lg" href="/signup">
                Get started
              </Link>
              <Link className="btn secondary lp-btn-lg" href="/demo">
                See the live demo
              </Link>
              <Link className="btn secondary lp-btn-lg" href="#pricing">
                See the $39 flat price
              </Link>
            </div>
            <p className="lp-note">
              $39/month flat · No per-unit pricing · No add-ons that switch on
              later
            </p>
          </div>

          <aside className="lp-sample-card" aria-label="Sample board dashboard">
            <div className="lp-sample-head">
              <span className="lp-sample-title">
                Palmetto Dunes Condos — Board view
              </span>
              <span className="lp-sample-badge">Sample</span>
            </div>
            <div className="lp-fund-row">
              <div className="lp-fund">
                <span className="lp-fund-label">Operating fund</span>
                <span className="lp-fund-amount">$12,840</span>
              </div>
              <div className="lp-fund">
                <span className="lp-fund-label">Reserve fund</span>
                <span className="lp-fund-amount">$38,250</span>
                <span className="lp-fund-sub">62% funded</span>
              </div>
            </div>
            <div
              className="lp-meter"
              role="img"
              aria-label="Reserve fund is 62 percent funded"
            >
              <span className="lp-meter-fill" style={{ width: "62%" }} />
            </div>
            <ul className="lp-sample-list">
              <li>
                <span className="lp-dot lp-dot-ok" /> December dues — 29 of 32
                units paid
              </li>
              <li>
                <span className="lp-dot lp-dot-warn" /> 3 units late — reminders
                already sent
              </li>
              <li>
                <span className="lp-dot lp-dot-info" /> Reserve study — due in
                47 days
              </li>
              <li>
                <span className="lp-dot lp-dot-ok" /> Owner records — all posted
                within 30 days
              </li>
            </ul>
            <p className="lp-sample-foot">
              Sample association, shown so you can see the shape of it — not a
              live account.
            </p>
          </aside>
        </div>
      </section>

      {/* ============ PICTURE BAND ============ */}
      <section className="lp-section" aria-label="Real screens from the app">
        <h2 className="lp-h2">What DuesLedger looks like</h2>
        <div className="lp-shots">
          <figure className="lp-shot">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src="/shots/demo-home.png"
              alt="The demo board's home screen: Palmetto Dunes' operating fund at $8,540.00, reserve fund at $20,185.00, and $1,500.00 owed by owners, each in its own card"
              width={1800}
              height={1200}
              loading="lazy"
            />
            <figcaption>
              Your money in two pots — and every screen reads the same
              numbers.
            </figcaption>
          </figure>
          <figure className="lp-shot">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src="/shots/demo-deadlines.png"
              alt="The demo board's Florida deadlines card — budget adoption, the state annual report, SIRS due, and the milestone inspection, each with its due date and the source the date came from — beside the list of papers owners can see"
              width={1600}
              height={1067}
              loading="lazy"
            />
            <figcaption>
              Florida deadlines, tracked with the date each one came from.
            </figcaption>
          </figure>
          <figure className="lp-shot">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src="/shots/records-checklist.png"
              alt="The Florida records self-audit page: the heading 'Is your records portal actually legal?', a counter reading 0 of 18 posted, and the first records on the 18-item checklist with empty checkboxes"
              width={1800}
              height={1200}
              loading="lazy"
            />
            <figcaption>
              The state&rsquo;s 18 records, as a checklist you can tap
              through.
            </figcaption>
          </figure>
          <figure className="lp-shot">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src="/shots/demo-polls.png"
              alt="Two polls on the demo board: 'Approve the 2027 landscaping contract?' — 3 votes yes, 2 no — and 'Paint the clubhouse blue?' — closed, 14 votes yes, 9 no"
              width={1800}
              height={1200}
              loading="lazy"
            />
            <figcaption>
              Polls, papers, and announcements — owners actually see them.
            </figcaption>
          </figure>
        </div>
        <p className="lp-shots-note">
          These are real screens from the live demo — tap through it
          yourself: <Link href="/demo">www.duesledger.com/demo</Link>
        </p>
      </section>

      {/* ============ PAIN ============ */}
      <section className="lp-section">
        <h2 className="lp-h2">Sound familiar?</h2>
        <div className="lp-grid lp-grid-3">
          <div className="lp-tile">
            <h3>Dues by check and shoebox</h3>
            <p>
              Monthly dues chased by paper check, spreadsheet, and reminder
              texts — and a late list that lives in the treasurer&rsquo;s head.
            </p>
          </div>
          <div className="lp-tile">
            <h3>Two kinds of money, one account</h3>
            <p>
              Operating money pays the bills. Reserve money is legally set
              aside for the roof and the big repairs. Mixed together, neither
              number means anything.
            </p>
          </div>
          <div className="lp-tile">
            <h3>Records owners can&rsquo;t see</h3>
            <p>
              Since January 1, 2026, Florida condo associations with 25 or
              more units must keep specified official records on a website or
              app for owners. Most small boards are still working out of a
              filing cabinet.
            </p>
          </div>
        </div>
      </section>

      {/* ============ FEATURES ============ */}
      <section className="lp-section" id="features">
        <h2 className="lp-h2">What DuesLedger does</h2>
        <div className="lp-grid lp-grid-2">
          <div className="lp-tile">
            <h3>Dues collected, late list clear</h3>
            <p>
              Owners pay monthly or quarterly dues by bank payment, with
              automatic reminders before and after the due date. You see who
              paid, who&rsquo;s late, and how late — on one screen.
              Bank-payment processing is passed through at the
              processor&rsquo;s actual cost and shown to the owner before they
              pay. We don&rsquo;t mark it up. A $250 dues payment costs the
              owner $2.02 by bank transfer (ACH — 0.8%, capped at $5) —
              disclosed before they pay, never a surprise.
            </p>
          </div>
          <div className="lp-tile">
            <h3>Operating and reserve, kept separate</h3>
            <p>
              Every dues payment splits into the two funds by your budget, and
              the software — not the treasurer&rsquo;s discipline — keeps them
              apart. The reserve fund shows a percent-funded number, so any
              board member can explain the balances in one screen.
            </p>
          </div>
          <div className="lp-tile">
            <h3>The owner-records portal</h3>
            <p>
              Minutes, budgets, financials, rules, and insurance in a protected
              owner-only section — with the posting date tracked for every
              record, so nothing quietly goes stale past Florida&rsquo;s 30-day
              posting window.
            </p>
          </div>
          <div className="lp-tile">
            <h3>Deadlines, before they&rsquo;re emergencies</h3>
            <p>
              Annual meeting, budget adoption, state filings, insurance
              renewal — and for buildings three stories or taller, reserve-study
              and milestone-inspection dates — tracked against your
              association&rsquo;s own dates, with warnings while there&rsquo;s
              still time.
            </p>
          </div>
          <div className="lp-tile">
            <h3>Resale packet in one click</h3>
            <p>
              When a unit sells, the packet your board owes the buyer is
              generated from the live books — balances, dues, and fees — instead
              of two weeks of panic and photocopies.
            </p>
          </div>
          <div className="lp-tile">
            <h3>A handover that isn&rsquo;t a shoebox</h3>
            <p>
              One click exports everything — units, owners, ledger, balances,
              documents, deadlines — in ordinary files. When the treasurer
              changes, the association&rsquo;s records don&rsquo;t walk out
              the door with them. And if you ever leave DuesLedger, you take
              everything with you.
            </p>
          </div>
          <div className="lp-tile">
            <h3>Owner polls and votes</h3>
            <p>
              Put a question to the owners — clubhouse paint, a landscaping
              contract, a rule change — and each unit gets one vote, cast
              from the owner&rsquo;s own sign-in. The board watches turnout
              while the vote is open and sees the totals when it closes. No
              paper ballots, no chasing signatures. For everyday board
              questions and owner votes.
            </p>
          </div>
          <div className="lp-tile">
            <h3>Announcements owners actually see</h3>
            <p>
              Pool deck closed Friday, gate code changed, meeting moved —
              post it once, and every owner sees it when they sign in to pay
              their dues. No group-text archaeology, no paper notice taped
              to a door in the rain.
            </p>
          
          <div className="lp-tile">
            <h3>Autopay, for owners who ask for it</h3>
            <p>
              Owners can put dues on autopay — the amount they owe is
              charged on the due date, straight from their bank, with
              the same at-cost fee disclosed before they enroll. Owners
              on autopay don&rsquo;t generate late fees, reminder
              traffic, or a line on the who&rsquo;s-behind list.
            </p>
          </div>
          <div className="lp-tile">
            <h3>Paper statements for owners without email</h3>
            <p>
              Every older condo has owners who will never have an email
              address. Flag them once, and one button prints a batch of
              statements — and late notices where one applies — ready
              to fold into envelopes. Included, like everything else.
            </p>
          </div>
          <div className="lp-tile">
            <h3>A year-end packet your CPA will thank you for</h3>
            <p>
              One click builds the year&rsquo;s packet: what each fund
              started and ended with, what was collected, what was
              spent and to whom — the records a CPA prepares your Form
              1120-H from, without the January shoebox.
            </p>
          </div>
</div>
        </div>
      </section>

      {/* ============ WHY BOARDS SWITCH ============ */}
      <section className="lp-section">
        <h2 className="lp-h2">Built for the complaints you&rsquo;ve read</h2>
        <p className="lp-section-lede">
          Read the reviews of the big HOA tools and the same four
          complaints come up again and again. DuesLedger was built
          against every one of them.
        </p>
        <div className="lp-grid lp-grid-2">
          <div className="lp-tile">
            <h3>“Too much software for a small board”</h3>
            <p>
              Six doors, plain words, one decision per screen. If an
              80-year-old treasurer can&rsquo;t run it without a
              training course, it isn&rsquo;t finished. There is no
              second product hiding behind this one.
            </p>
          </div>
          <div className="lp-tile">
            <h3>“Our owners won&rsquo;t log in”</h3>
            <p>
              There is no password to pay: the owner taps the link in
              their email and pays. Owners who want it can turn on
              autopay and never think about it again — and a button
              puts DuesLedger on their phone&rsquo;s home screen, no
              app store involved.
            </p>
          </div>
          <div className="lp-tile">
            <h3>“Reports you can&rsquo;t take with you”</h3>
            <p>
              Full export of everything, any time, in ordinary files —
              plus a one-click year-end packet for your CPA. If you
              ever leave, you take it all with you. Your records were
              never hostage.
            </p>
          </div>
          <div className="lp-tile">
            <h3>“Fees you can&rsquo;t look up”</h3>
            <p>
              One rival&rsquo;s pricing page tells you to “confirm
              current subscription rates, payment processing fees…
              with our team before purchasing.” Ours are on this page:
              bank payment costs the owner 0.8%, capped at $5, shown
              before they pay. That is the whole fee list.
            </p>
          </div>
        </div>
      </section>

      {/* ============ TRUE COST ============ */}
      <section className="lp-section">
        <h2 className="lp-h2">The true cost, side by side</h2>
        <p className="lp-section-lede">
          Prices below are from each company&rsquo;s own pricing page
          (checked December 2026). Read the “watch out for” column —
          that&rsquo;s where the real price lives.
        </p>
        <div style={{ overflowX: "auto" }}>
          <table>
            <thead>
              <tr>
                <th>Tool</th>
                <th>What a small board pays</th>
                <th>Watch out for</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  <strong>DuesLedger</strong>
                </td>
                <td>
                  <strong>$39/month flat</strong> — any size board, every
                  feature in
                </td>
                <td>
                  <strong>
                    No add-ons. Nothing switches itself on. Everything
                    is in the $39.
                  </strong>
                </td>
              </tr>
              <tr>
                <td>Others — tiered pricing, AI add-on switched on</td>
                <td>
                  $49/month for 1–25 units, $59/month at 26–50 (billed
                  yearly)
                </td>
                <td>
                  Its AI assistant “comes switched on with every new
                  account” and starts billing in month 4 — +$24.50/month,
                  so the $49 plan becomes $73.50/month. Owners pay a
                  flat $2.45 per bank payment.
                </td>
              </tr>
              <tr>
                <td>
                  Others — tiered pricing, fees confirmed only on a
                  sales call
                </td>
                <td>$49/month for 1–25 units, $69/month at 26–50</td>
                <td>
                  Payment fees aren&rsquo;t published — its pricing page
                  says to confirm them “with our team before
                  purchasing.”
                </td>
              </tr>
              <tr>
                <td>Others — website only, no books</td>
                <td>$70–$75/month</td>
                <td>
                  A website with no books at all — and the website
                  itself stays the vendor&rsquo;s property, in its own
                  words “rented to communities.”
                </td>
              </tr>
              <tr>
                <td>Others — annual prepay, set it up yourself</td>
                <td>$399/year, paid up front</td>
                <td>
                  Cheaper — and you set it up yourself from a setup
                  guide. No Florida records law or deadline calendar.
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p>
          <strong>The owner&rsquo;s fee, too:</strong> on $250 dues,
          your owner pays <strong>$2.02</strong> by bank transfer with
          DuesLedger — the processor&rsquo;s actual cost, shown before
          they pay. Others charge a flat $2.45 per payment.
        </p>
        <div className="lp-grid lp-grid-2">
          <div className="lp-tile">
            <h3>Florida, built in — not a guide</h3>
            <p>
              Other tools publish articles about Florida law.
              DuesLedger computes your board&rsquo;s actual dates —
              budget adoption, the state annual report, the reserve
              study, the milestone inspection — and tracks the posting
              date of every record on the 18-item list in Florida
              Statute § 718.111(12)(g). The law is in the tool, not in
              a blog post.
            </p>
          </div>
          <div className="lp-tile">
            <h3>Check your own records portal</h3>
            <p>
              Florida&rsquo;s 25-and-over records rule took effect
              January 1, 2026. Run our free two-minute self-audit —
              the 18 records, yes or no — and see where your board
              stands.{" "}
              <Link href="/florida-records">
                Take the records self-audit →
              </Link>
            </p>
          </div>
        </div>
      </section>

      {/* ============ EVERYTHING IN THE $39 ============ */}
      <section className="lp-section" aria-label="Everything included in the $39 price">
        <h2 className="lp-h2">Everything in the $39</h2>
        <ul className="lp-check-list lp-check-list-2col">
          <li>Dues collection</li>
          <li>Owner payments by bank transfer or card</li>
          <li>Owner autopay</li>
          <li>Printed statements for owners without email</li>
          <li>The Florida records portal + deadline calendar</li>
          <li>Polls &amp; votes</li>
          <li>Announcements</li>
          <li>Questions to the board</li>
          <li>The year-end accountant packet</li>
          <li>Free move-in (we import your owner list)</li>
          <li>Email support from a real person</li>
        </ul>
        <p>
          <strong>
            No add-ons. Nothing switches itself on. Everything is in the
            $39.
          </strong>
        </p>
      </section>

      {/* ============ PRICING ============ */}
      <section className="lp-section" id="pricing">
        <div className="lp-pricing-inner">
          <div>
            <h2 className="lp-h2">One price. Everything in.</h2>
            <p>
              No per-unit tiers that grow with your association. No feature
              that turns itself on in month four. No per-payment skim on your
              owners&rsquo; dues. The price is the price.
            </p>
            <ul className="lp-check-list">
              <li>Dues collection with automatic reminders</li>
              <li>Two-fund books with percent-funded reserve view</li>
              <li>Owner-records portal with posting-date tracking</li>
              <li>Deadline calendar for your association&rsquo;s dates</li>
              <li>Resale packets generated from the books</li>
              <li>Full export of everything, any time</li>
              <li>Owner autopay — no more chasing the same units</li>
              <li>Printed statements for owners without email</li>
              <li>Year-end packet for your CPA</li>
            </ul>
          </div>
          <div className="lp-price-card">
            <span className="lp-price-amount">$39</span>
            <span className="lp-price-per">per month, per association</span>
            <span className="lp-price-flat">
              Flat. That&rsquo;s the whole price list.
            </span>
            <Link className="btn lp-btn-light lp-btn-block" href="/signup">
              Get started
            </Link>
            <Link
              className="btn lp-btn-block"
              href="/demo"
              style={{
                marginTop: "0.5rem",
                background: "transparent",
                color: "#fff",
                border: "1px solid #fff",
              }}
            >
              See the live demo
            </Link>
            <p className="lp-price-note">
              Payment processing passed through at actual cost, shown before
              the owner pays.
            </p>
          </div>
        </div>
      </section>

      {/* ============ GETTING STARTED ============ */}
      <section className="lp-section" id="pilot">
        <h2 className="lp-h2">Getting started</h2>
        <p className="lp-section-lede">
          DuesLedger is $39 a month for any self-managed board. Every
          feature in, no per-unit pricing, no add-ons that switch on later.
        </p>
        <div className="lp-grid lp-grid-3">
          <div className="lp-tile">
            <h3>We move you in, free</h3>
            <p>
              The founder personally imports your owner list and opening
              balances from your spreadsheets, and checks the first dues run
              with you. Your setup is a phone call, not a project.
            </p>
          </div>
          <div className="lp-tile">
            <h3>Cancel anytime</h3>
            <p>
              No contract and no lock-in. If you leave, you export
              everything — your records were never hostage.
            </p>
          </div>
          <div className="lp-tile">
            <h3>A human answers</h3>
            <p>
              At this size, the founder is the support desk. Problems get fixed
              by the person who built it.
            </p>
          </div>
        </div>
        <div className="btn-row">
          <Link className="btn lp-btn-lg" href="/signup">
            Get started
          </Link>
        </div>
      </section>

      {/* ============ TRUST / LEGAL LINES ============ */}
      <section className="lp-section">
        <h2 className="lp-h2">How your money and records are handled</h2>
        <div className="lp-grid lp-grid-2">
          <div className="lp-tile">
            <h3>We never hold your money</h3>
            <p>
              Dues go from the owner straight to your association&rsquo;s own
              bank account through our payment processor, Stripe. Payments run
              through Stripe Connect and your association is the merchant of
              record. DuesLedger never holds, pools, or routes association
              funds.
            </p>
          </div>
          <div className="lp-tile">
            <h3>Software, not a management company</h3>
            <p>
              DuesLedger is software and setup help only. We are not a
              community association manager, property manager, or accounting
              firm, and the app does not give legal advice. Your board keeps
              its own responsibilities — the tool tracks, reminds, and
              generates paperwork from your books.
            </p>
          </div>
        </div>
      </section>

      {/* ============ CONTACT ============ */}
      <section className="lp-section" id="contact">
        <h2 className="lp-h2">Contact &amp; support</h2>
        <p className="lp-section-lede">
          Support is by email, and a human answers — the founder is the
          support desk. Email us at{" "}
          <a href="mailto:support@duesledger.com">support@duesledger.com</a>{" "}
          and we&rsquo;ll get back to you.
        </p>
      </section>

      <PublicFooter />
    </>
  );
}
