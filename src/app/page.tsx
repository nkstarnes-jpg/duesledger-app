import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import type { Association, PendingBoardInvite } from "@/lib/types";
import { acceptInvite } from "@/app/invites/actions";
import PublicFooter from "@/components/PublicFooter";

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
              For self-managed condo &amp; HOA boards · 25–60 units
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
                Start your pilot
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
          </div>
        </div>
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
            </ul>
          </div>
          <div className="lp-price-card">
            <span className="lp-price-amount">$39</span>
            <span className="lp-price-per">per month, per association</span>
            <span className="lp-price-flat">
              Flat. That&rsquo;s the whole price list.
            </span>
            <Link className="btn lp-btn-light lp-btn-block" href="/signup">
              Start your pilot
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

      {/* ============ PILOT ============ */}
      <section className="lp-section" id="pilot">
        <h2 className="lp-h2">The founding pilot</h2>
        <p className="lp-section-lede">
          DuesLedger is opening a small number of founding pilot spots for
          self-managed Florida condominium associations of 25–60 units. This is
          a pilot, not a finished national launch — and that&rsquo;s the deal
          in your favor:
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
            <h3>Six months at $39/month</h3>
            <p>
              And it stays $39 after the pilot — the founding price is
              locked for founding boards. Cancel anytime. If you leave, you
              export everything — your records were never hostage.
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
            Start your pilot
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
          Support is by email, and a human answers — at pilot size, the
          founder is the support desk. Email us at{" "}
          <a href="mailto:support@duesledger.com">support@duesledger.com</a>{" "}
          and we&rsquo;ll get back to you.
        </p>
      </section>

      <PublicFooter />
    </>
  );
}
