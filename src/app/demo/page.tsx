import type { Metadata } from "next";
import Link from "next/link";
import { createServiceClient } from "@/lib/supabase/service";
import { getChargeBalances } from "@/lib/charges";
import { DEMO_ASSOCIATION_ID } from "@/lib/demo";
import { formatMoney, toNumber } from "@/lib/format";
import type {
  ComplianceDeadline,
  DeadlineType,
  FundBalance,
  ReserveStatus,
} from "@/lib/types";

// The public sales demo. Read-only by construction: this page is a
// server component that fetches the fictional Palmetto Dunes
// association through the service-role client (RLS would otherwise
// hide everything from a signed-out visitor) and renders VALUES
// ONLY — no forms, no server actions, no buttons inside the panels.
// The only links on the page are the two signup calls to action.
//
// The numbers are the product's real math, not a mock-up: fund cards
// read the same fund_cash_balances view Home reads, "owed by owners"
// runs the same getChargeBalances helper, and the reserve picture
// comes from association_reserve_status — so what a prospect sees is
// exactly what a board sees.

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: { absolute: "See DuesLedger Running — Live Demo" },
  description:
    "Watch a fictional Florida condo board run on DuesLedger: dues, two-fund books, reserves, deadlines, and owner records — live numbers, no sign-up needed.",
  alternates: { canonical: "https://duesledger.com/demo" },
  openGraph: {
    title: "See DuesLedger Running — Live Demo",
    description:
      "Watch a fictional Florida condo board run on DuesLedger: dues, two-fund books, reserves, deadlines, and owner records — live numbers, no sign-up needed.",
    url: "https://duesledger.com/demo",
  },
  twitter: {
    title: "See DuesLedger Running — Live Demo",
    description:
      "Watch a fictional Florida condo board run on DuesLedger: dues, two-fund books, reserves, deadlines, and owner records — live numbers, no sign-up needed.",
  },
};

const DEADLINE_LABELS: Partial<Record<DeadlineType, string>> = {
  annual_meeting: "Annual meeting",
  budget_adoption: "Budget adoption",
  state_annual_report: "State annual report",
  insurance_renewal: "Insurance renewal",
  sirs_due: "SIRS due",
  milestone_inspection: "Milestone inspection",
  records_posting: "Records posting",
  resale_packet_due: "Resale packet due",
  custom: "Custom",
};

const STATUS_BADGE: Record<string, string> = {
  overdue: "error",
  due_soon: "warn",
  upcoming: "",
  done: "ok",
};

interface DemoData {
  association: {
    display_name: string;
    legal_name: string;
    city: string | null;
    state: string | null;
    unit_count: number;
  };
  operatingCash: number;
  reserveCash: number;
  reserveStatus: ReserveStatus | null;
  owedByOwners: number;
  behind: { unitLabel: string; ownerName: string; balance: number }[];
  deadlines: ComplianceDeadline[];
  documents: { id: string; title: string; category: string; posted_at: string }[];
  polls: {
    id: string;
    question: string;
    status: string;
    options: string[];
    counts: Record<string, number>;
    ballotsCast: number;
  }[];
}

async function loadDemo(): Promise<DemoData | null> {
  try {
    const supabase = createServiceClient();
    // getChargeBalances is typed for the cookie-based server client;
    // the service client speaks the same PostgREST surface.
    const db = supabase as unknown as Parameters<
      typeof getChargeBalances
    >[0];

    const { data: assoc } = await supabase
      .from("associations")
      .select("display_name, legal_name, city, state, unit_count")
      .eq("id", DEMO_ASSOCIATION_ID)
      .maybeSingle();
    if (!assoc) return null;

    const { data: funds } = await supabase
      .from("fund_cash_balances")
      .select(
        "association_id, fund_id, fund_type, name, parent_fund_id, is_system, balance",
      )
      .eq("association_id", DEMO_ASSOCIATION_ID);
    const fundRows = (funds ?? []) as unknown as FundBalance[];
    const operating = fundRows.find(
      (f) => f.is_system && f.fund_type === "operating",
    );
    const reserveCash = fundRows
      .filter((f) => f.fund_type === "reserve")
      .reduce((sum, f) => sum + toNumber(f.balance), 0);

    const { data: reserveStatusData } = await supabase
      .from("association_reserve_status")
      .select(
        "association_id, reserve_balance, study_id, study_type, study_date, next_due_date, component_count, required_total, percent_funded, shortfall, underfunded",
      )
      .eq("association_id", DEMO_ASSOCIATION_ID)
      .maybeSingle();

    // Owed by owners + who's behind: every charge's balance from the
    // shared helper, grouped per unit.
    const { data: chargesData } = await supabase
      .from("charges")
      .select("id, unit_id, amount")
      .eq("association_id", DEMO_ASSOCIATION_ID);
    const charges = (chargesData ?? []) as unknown as {
      id: string;
      unit_id: string;
      amount: number;
    }[];
    const balances = await getChargeBalances(db, charges);
    let owedByOwners = 0;
    const owedByUnit = new Map<string, number>();
    for (const c of charges) {
      const bal = balances.get(c.id)?.balance ?? 0;
      if (bal <= 0) continue;
      owedByOwners += bal;
      owedByUnit.set(c.unit_id, (owedByUnit.get(c.unit_id) ?? 0) + bal);
    }

    const { data: unitsData } = await supabase
      .from("units")
      .select("id, unit_label")
      .eq("association_id", DEMO_ASSOCIATION_ID);
    const unitLabel = new Map(
      ((unitsData ?? []) as { id: string; unit_label: string }[]).map(
        (u) => [u.id, u.unit_label],
      ),
    );
    const { data: ownersData } = await supabase
      .from("owners")
      .select("unit_id, display_name")
      .eq("association_id", DEMO_ASSOCIATION_ID)
      .is("ownership_end", null);
    const ownerName = new Map(
      ((ownersData ?? []) as { unit_id: string; display_name: string }[]).map(
        (o) => [o.unit_id, o.display_name],
      ),
    );
    const behind = [...owedByUnit.entries()]
      .map(([unitId, balance]) => ({
        unitLabel: unitLabel.get(unitId) ?? "Unit",
        ownerName: ownerName.get(unitId) ?? "",
        balance,
      }))
      .sort((a, b) => b.balance - a.balance);

    const { data: deadlinesData } = await supabase
      .from("compliance_deadlines")
      .select(
        "id, association_id, deadline_type, due_date, source, source_ref, status, reminder_schedule, completed_at, completed_by_user_id, created_by_user_id, created_at",
      )
      .eq("association_id", DEMO_ASSOCIATION_ID)
      .neq("status", "done")
      .order("due_date", { ascending: true });
    const deadlines = (deadlinesData ?? []) as unknown as ComplianceDeadline[];

    const { data: docsData } = await supabase
      .from("documents")
      .select("id, title, category, posted_at")
      .eq("association_id", DEMO_ASSOCIATION_ID)
      .eq("visibility", "owners")
      .order("posted_at", { ascending: false });
    const documents = (docsData ?? []) as unknown as DemoData["documents"];

    const { data: votesData } = await supabase
      .from("votes")
      .select("id, question, options, status")
      .eq("association_id", DEMO_ASSOCIATION_ID)
      .in("status", ["open", "closed"])
      .order("created_at", { ascending: false });
    const votes = (votesData ?? []) as unknown as {
      id: string;
      question: string;
      options: string[];
      status: string;
    }[];
    const polls = await Promise.all(
      votes.map(async (v) => {
        const { data: ballotsData } = await supabase
          .from("ballots")
          .select("choice")
          .eq("vote_id", v.id);
        const counts: Record<string, number> = {};
        for (const opt of v.options) counts[opt] = 0;
        for (const b of (ballotsData ?? []) as { choice: string }[]) {
          counts[b.choice] = (counts[b.choice] ?? 0) + 1;
        }
        return {
          id: v.id,
          question: v.question,
          status: v.status,
          options: v.options,
          counts,
          ballotsCast: (ballotsData ?? []).length,
        };
      }),
    );

    return {
      association: assoc as DemoData["association"],
      operatingCash: operating ? toNumber(operating.balance) : 0,
      reserveCash,
      reserveStatus: reserveStatusData as unknown as ReserveStatus | null,
      owedByOwners,
      behind,
      deadlines,
      documents,
      polls,
    };
  } catch {
    return null;
  }
}

export default async function DemoPage() {
  const demo = await loadDemo();

  return (
    <>
      <div
        className="notice info"
        style={{
          position: "sticky",
          top: "0.5rem",
          zIndex: 5,
          display: "flex",
          flexWrap: "wrap",
          gap: "0.75rem",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <span>
          <strong>Live demo</strong> — Palmetto Dunes is a made-up
          association with made-up data, so you can look around. Nothing
          here can be changed.
        </span>
        <Link className="btn" href="/signup">
          Start your board — $39/mo
        </Link>
      </div>

      {demo === null ? (
        <div className="card">
          <h1>Demo is being set up</h1>
          <p className="muted">
            The sample board is not ready yet. Check back soon — or start
            your own board and see the real thing with your own numbers.
          </p>
          <div className="btn-row">
            <Link className="btn" href="/signup">
              Start your board — $39/mo
            </Link>
          </div>
        </div>
      ) : (
        <>
          <div className="card">
            <h1 style={{ marginBottom: "0.25rem" }}>
              {demo.association.display_name}
            </h1>
            <p className="muted" style={{ marginTop: 0 }}>
              {demo.association.legal_name} ·{" "}
              {demo.association.city ?? "Sarasota"},{" "}
              {demo.association.state ?? "FL"} ·{" "}
              {demo.association.unit_count} units · Board view
            </p>
            <p className="muted small" style={{ marginBottom: 0 }}>
              This is what the board sees when it signs in. Owners see
              their own unit, the records below, and the polls — never
              another owner&rsquo;s balance.
            </p>
          </div>

          <div className="grid">
            <div className="card fund-card">
              <div className="fund-label">Operating fund</div>
              <div className="fund-balance">
                {formatMoney(demo.operatingCash)}
              </div>
              <p className="muted small">
                Cash in the bank. Day-to-day money: bills, lawn,
                insurance. Counted only once it has actually arrived —
                straight from the ledger, it cannot be edited by hand.
              </p>
            </div>
            <div className="card fund-card">
              <div className="fund-label">Reserve fund</div>
              <div className="fund-balance">
                {formatMoney(demo.reserveCash)}
              </div>
              <p className="muted small">
                Cash in the bank. The roof-and-repairs fund, kept legally
                separate from operating money.
                {demo.reserveStatus?.study_id &&
                demo.reserveStatus.percent_funded !== null &&
                demo.reserveStatus.percent_funded !== undefined ? (
                  <>
                    {" "}
                    <strong>
                      {toNumber(demo.reserveStatus.percent_funded)}%
                      funded
                    </strong>{" "}
                    against the study&rsquo;s{" "}
                    {formatMoney(demo.reserveStatus.required_total)}{" "}
                    required.
                    {demo.reserveStatus.underfunded ? (
                      <>
                        {" "}
                        <span className="badge warn">Underfunded</span>{" "}
                        {formatMoney(demo.reserveStatus.shortfall)} short.
                      </>
                    ) : null}
                  </>
                ) : null}
              </p>
            </div>
            <div className="card fund-card">
              <div className="fund-label">Owed by owners</div>
              <div className="fund-balance">
                {formatMoney(demo.owedByOwners)}
              </div>
              <p className="muted small">
                Still to collect. Dues and late fees owners have been
                billed but have not paid yet — not counted in the cash
                above until it arrives.
              </p>
            </div>
          </div>

          <div className="grid">
            <div className="card">
              <h2 style={{ marginTop: 0 }}>Who&rsquo;s behind</h2>
              {demo.behind.length === 0 ? (
                <p className="muted">
                  Nobody owes anything right now.
                </p>
              ) : (
                <>
                  <table>
                    <tbody>
                      {demo.behind.slice(0, 6).map((row) => (
                        <tr key={row.unitLabel}>
                          <td>
                            Unit {row.unitLabel}
                            {row.ownerName ? (
                              <span className="muted small">
                                {" "}
                                — {row.ownerName}
                              </span>
                            ) : null}
                          </td>
                          <td style={{ textAlign: "right" }}>
                            {formatMoney(row.balance)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <p className="small muted">
                    {demo.behind.length}{" "}
                    {demo.behind.length === 1 ? "unit owes" : "units owe"}{" "}
                    {formatMoney(demo.owedByOwners)} in total, late fees
                    included. In the real app the board sends friendly
                    reminders from here — never anything threatening.
                  </p>
                </>
              )}
            </div>

            <div className="card">
              <h2 style={{ marginTop: 0 }}>Reserves</h2>
              {demo.reserveStatus?.study_id ? (
                <>
                  <p>
                    <strong>
                      {demo.reserveStatus.percent_funded !== null &&
                      demo.reserveStatus.percent_funded !== undefined
                        ? `${toNumber(demo.reserveStatus.percent_funded)}% funded`
                        : "Study on file"}
                    </strong>{" "}
                    — the study calls for{" "}
                    {formatMoney(demo.reserveStatus.required_total)}{" "}
                    across{" "}
                    {demo.reserveStatus.component_count ?? 0} parts of
                    the building.
                  </p>
                  <div
                    className="lp-meter"
                    role="img"
                    aria-label={`Reserve fund is ${toNumber(demo.reserveStatus.percent_funded)} percent funded`}
                  >
                    <span
                      className="lp-meter-fill"
                      style={{
                        width: `${Math.min(100, Math.max(0, toNumber(demo.reserveStatus.percent_funded)))}%`,
                      }}
                    />
                  </div>
                  <p className="small muted">
                    Study dated{" "}
                    {demo.reserveStatus.study_date
                      ? new Date(
                          `${demo.reserveStatus.study_date}T00:00:00`,
                        ).toLocaleDateString("en-US")
                      : "—"}
                    {demo.reserveStatus.next_due_date
                      ? ` · next study due ${new Date(`${demo.reserveStatus.next_due_date}T00:00:00`).toLocaleDateString("en-US")}`
                      : ""}
                    . DuesLedger tracks the study your licensed firm
                    prepared — it never prepares one.
                  </p>
                </>
              ) : (
                <p className="muted">
                  No reserve study recorded yet. When the board adds
                  one, this panel shows the percent-funded picture.
                </p>
              )}
            </div>
          </div>

          <div className="grid">
            <div className="card">
              <h2 style={{ marginTop: 0 }}>Florida deadlines</h2>
              {demo.deadlines.length === 0 ? (
                <p className="muted">No deadlines on the calendar.</p>
              ) : (
                <table>
                  <tbody>
                    {demo.deadlines.map((d) => (
                      <tr key={d.id}>
                        <td>
                          {DEADLINE_LABELS[d.deadline_type] ?? d.deadline_type}
                          <br />
                          <span className="small muted">{d.source}</span>
                        </td>
                        <td className="small" style={{ whiteSpace: "nowrap" }}>
                          {new Date(
                            `${d.due_date}T00:00:00`,
                          ).toLocaleDateString("en-US")}
                        </td>
                        <td>
                          <span
                            className={
                              "badge " + (STATUS_BADGE[d.status] ?? "")
                            }
                          >
                            {d.status.replace("_", " ")}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <p className="small muted">
                Every date carries where it came from.{" "}
                <strong>Not legal advice</strong> — DuesLedger tracks
                dates and reminds the board.
              </p>
              <p className="small muted">
                SIRS is the Structural Integrity Reserve Study — the
                state-required study of the building&rsquo;s big parts.
              </p>
            </div>

            <div className="card">
              <h2 style={{ marginTop: 0 }}>Papers owners can see</h2>
              {demo.documents.length === 0 ? (
                <p className="muted">No records posted yet.</p>
              ) : (
                <ul style={{ margin: "0.5rem 0", paddingLeft: "1.25rem" }}>
                  {demo.documents.map((doc) => (
                    <li key={doc.id} style={{ margin: "0.35rem 0" }}>
                      {doc.title}{" "}
                      <span className="small muted">
                        · posted{" "}
                        {new Date(doc.posted_at).toLocaleDateString(
                          "en-US",
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <p className="small muted">
                In the real app, owners download these from their own
                sign-in — Florida&rsquo;s records rule for associations
                with 25 or more units, handled. Posting dates are
                tracked, so nothing quietly goes stale.
              </p>
            </div>
          </div>

          {demo.polls.map((poll) => {
            const max = Math.max(1, ...Object.values(poll.counts));
            return (
              <div className="card" key={poll.id}>
                <h2 style={{ marginTop: 0 }}>
                  {poll.question}{" "}
                  <span
                    className={
                      "badge " + (poll.status === "open" ? "ok" : "warn")
                    }
                  >
                    {poll.status}
                  </span>
                </h2>
                <p className="small muted">
                  {poll.ballotsCast}{" "}
                  {poll.ballotsCast === 1 ? "unit has" : "units have"}{" "}
                  voted. Each unit can vote only once. For board polls
                  and general owner votes; not for statutory
                  secret-ballot board elections.
                </p>
                <table>
                  <tbody>
                    {poll.options.map((option) => {
                      const count = poll.counts[option] ?? 0;
                      return (
                        <tr key={option}>
                          <td style={{ width: "8rem" }}>{option}</td>
                          <td>
                            <div
                              className="lp-meter"
                              role="img"
                              aria-label={`${option}: ${count} votes`}
                            >
                              <span
                                className="lp-meter-fill"
                                style={{
                                  width: `${(count / max) * 100}%`,
                                  ...(option === "No"
                                    ? { background: "var(--muted)" }
                                    : {}),
                                }}
                              />
                            </div>
                          </td>
                          <td
                            style={{
                              width: "6rem",
                              textAlign: "right",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {count} {count === 1 ? "vote" : "votes"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            );
          })}

          <section className="lp-section" id="pricing">
            <div className="lp-pricing-inner">
              <div>
                <h2 className="lp-h2">
                  Your board could look like this by Friday.
                </h2>
                <p>
                  We move your owner list and opening balances in for
                  you, free. Then dues, books, and deadlines run like
                  this — in plain words, on one screen.
                </p>
              </div>
              <div className="lp-price-card">
                <span className="lp-price-amount">$39</span>
                <span className="lp-price-per">
                  per month, per association
                </span>
                <span className="lp-price-flat">
                  $39/mo flat.
                </span>
                <Link
                  className="btn lp-btn-light lp-btn-block"
                  href="/signup"
                >
                  Start your board
                </Link>
                <p className="lp-price-note">
                  No per-unit pricing. No add-ons that switch on later.
                </p>
              </div>
            </div>
          </section>
        </>
      )}
    </>
  );
}
