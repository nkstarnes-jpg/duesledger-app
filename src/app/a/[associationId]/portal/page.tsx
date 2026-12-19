import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getMembership } from "@/lib/associations";
import { formatMoney, toNumber } from "@/lib/format";
import type {
  Announcement,
  AssociationDocument,
  Ballot,
  BoardDirectoryEntry,
  Owner,
  OwnerAssociationSummary,
  Payment,
  Project,
  Unit,
  UnitBalance,
  Vote,
} from "@/lib/types";
import { castBallot } from "./actions";

interface VoteResults {
  status: string;
  totals: Record<string, number> | null;
  ballots_cast: number;
  eligible_units: number;
  note?: string;
}

const DOC_LABELS: Record<string, string> = {
  declaration: "Declaration / CC&Rs",
  bylaws: "Bylaws",
  rules: "Rules",
  budget: "Budget",
  financial_report: "Financial report",
  minutes: "Minutes",
  agenda: "Agenda",
  notice: "Notice",
  insurance: "Insurance",
  contract: "Contract",
  reserve_study: "Reserve study",
  inspection_report: "Inspection report",
  resale_packet: "Resale packet",
  other: "Other",
};

export default async function PortalPage({
  params,
  searchParams,
}: {
  params: Promise<{ associationId: string }>;
  searchParams: Promise<{ error?: string; notice?: string }>;
}) {
  const { associationId } = await params;
  const sp = await searchParams;

  const membership = await getMembership(associationId);
  if (!membership) notFound();

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) notFound();

  // Lazy claim: covers a homeowner whose first session predates the
  // callback claim (or who was linked by email after signing in). The
  // RPC is idempotent and only ever links rows matching the login email.
  await supabase.rpc("claim_owner_portal");

  const { data: myOwnersData } = await supabase
    .from("owners")
    .select(
      "id, association_id, unit_id, display_name, email, phone, mailing_address, ownership_start, ownership_end, portal_user_id",
    )
    .eq("association_id", associationId)
    .eq("portal_user_id", user.id)
    .is("ownership_end", null);
  const myOwners = (myOwnersData ?? []) as unknown as Owner[];
  const myUnitIds = myOwners.map((o) => o.unit_id);

  const { data: unitsData } = await supabase
    .from("units")
    .select("id, association_id, unit_label, building, dues_amount_override, created_at")
    .eq("association_id", associationId)
    .in("id", myUnitIds.length > 0 ? myUnitIds : ["00000000-0000-0000-0000-000000000000"]);
  const unitById = new Map(
    ((unitsData ?? []) as unknown as Unit[]).map((u) => [u.id, u]),
  );

  const { data: balancesData } = await supabase
    .from("unit_balances")
    .select("association_id, unit_id, unit_label, balance")
    .eq("association_id", associationId)
    .in("unit_id", myUnitIds.length > 0 ? myUnitIds : ["00000000-0000-0000-0000-000000000000"]);
  const balanceByUnit = new Map(
    ((balancesData ?? []) as unknown as UnitBalance[]).map((b) => [
      b.unit_id,
      toNumber(b.balance),
    ]),
  );
  const totalDue = myUnitIds.reduce(
    (sum, id) => sum + Math.max(0, balanceByUnit.get(id) ?? 0),
    0,
  );

  const { data: paymentsData } = await supabase
    .from("payments")
    .select(
      "id, association_id, unit_id, owner_id, charge_id, method, status, amount, processing_fee, check_number, failure_reason, received_at, created_at",
    )
    .eq("association_id", associationId)
    .in("unit_id", myUnitIds.length > 0 ? myUnitIds : ["00000000-0000-0000-0000-000000000000"])
    .order("created_at", { ascending: false })
    .limit(25);
  const myPayments = (paymentsData ?? []) as unknown as Payment[];

  const { data: docsData } = await supabase
    .from("documents")
    .select(
      "id, association_id, category, title, storage_key, file_name, visibility, posted_at, redacted, created_at",
    )
    .eq("association_id", associationId)
    .eq("visibility", "owners")
    .order("posted_at", { ascending: false });
  const documents = (docsData ?? []) as unknown as AssociationDocument[];

  const { data: votesData } = await supabase
    .from("votes")
    .select(
      "id, association_id, question, description, options, status, opens_at, closes_at, exclude_delinquent, created_at, closed_at",
    )
    .eq("association_id", associationId)
    .in("status", ["open", "closed"])
    .order("created_at", { ascending: false });
  const votes = (votesData ?? []) as unknown as Vote[];

  const { data: ballotsData } = await supabase
    .from("ballots")
    .select("id, vote_id, association_id, unit_id, choice, cast_by_user_id, cast_at")
    .eq("association_id", associationId)
    .in("unit_id", myUnitIds.length > 0 ? myUnitIds : ["00000000-0000-0000-0000-000000000000"]);
  const myBallots = (ballotsData ?? []) as unknown as Ballot[];
  const ballotByVoteUnit = new Map(
    myBallots.map((b) => [`${b.vote_id}:${b.unit_id}`, b]),
  );

  const resultsByVote = new Map<string, VoteResults | null>();
  for (const vote of votes) {
    const { data } = await supabase.rpc("get_vote_results", {
      p_vote_id: vote.id,
    });
    resultsByVote.set(vote.id, (data as VoteResults | null) ?? null);
  }

  // Phase 5 portal reads: announcements and projects are member-
  // readable rows; the budget/reserve summary and the board directory
  // come from member-gated RPCs that return totals and names only —
  // never another unit's rows, never a board member's email.
  const { data: announcementsData } = await supabase
    .from("announcements")
    .select(
      "id, association_id, title, body, published_at, created_by_user_id, created_at, updated_at",
    )
    .eq("association_id", associationId)
    .order("published_at", { ascending: false })
    .limit(10);
  const announcements = (announcementsData ?? []) as unknown as Announcement[];

  const { data: projectsData } = await supabase
    .from("projects")
    .select(
      "id, association_id, title, status, scheduled_date, note, created_by_user_id, created_at, updated_at",
    )
    .eq("association_id", associationId)
    .order("created_at", { ascending: false });
  const projects = (projectsData ?? []) as unknown as Project[];

  const { data: summaryData } = await supabase.rpc(
    "get_owner_association_summary",
    { p_association_id: associationId },
  );
  const summary = (summaryData as OwnerAssociationSummary | null) ?? null;

  const { data: directoryData } = await supabase.rpc("get_board_directory", {
    p_association_id: associationId,
  });
  const directory = (directoryData as BoardDirectoryEntry[] | null) ?? [];

  const castBound = castBallot.bind(null, associationId);

  return (
    <>
      <h1>My portal</h1>
      <p className="muted">
        Your unit, your balance, your receipts — straight from the
        association&rsquo;s ledger.
      </p>
      {sp.error ? <div className="notice error">{sp.error}</div> : null}
      {sp.notice ? <div className="notice info">{sp.notice}</div> : null}

      {myOwners.length === 0 ? (
        <div className="card">
          <h2>No unit is linked to your login yet</h2>
          <p className="muted">
            This page fills in once your owner record carries the email
            you signed in with. If your board has a different email on
            file for you, ask them to update it on the roster — or sign
            in with the address they have.
          </p>
        </div>
      ) : (
        <>
          <div className="card">
            <h2 style={{ marginTop: 0 }}>
              {totalDue > 0
                ? `You owe ${formatMoney(totalDue)}`
                : "You are paid up — nothing owed"}
            </h2>
            {myOwners.map((owner) => {
              const unit = unitById.get(owner.unit_id);
              const balance = balanceByUnit.get(owner.unit_id) ?? 0;
              return (
                <p key={owner.id} style={{ margin: "0.25rem 0" }}>
                  <strong>{unit?.unit_label ?? "Your unit"}</strong>
                  {unit?.building ? (
                    <span className="muted"> · {unit.building}</span>
                  ) : null}{" "}
                  — balance {formatMoney(balance)}
                </p>
              );
            })}
            <div className="btn-row" style={{ marginTop: "1rem" }}>
              <Link className="btn" href={`/a/${associationId}/pay`}>
                Pay dues
              </Link>
              <Link className="btn secondary" href={`/a/${associationId}/pay`}>
                Turn on autopay
              </Link>
            </div>
            <p className="small muted">
              Both buttons open the pay page: pay by bank transfer or
              card (the exact Stripe fee is shown before you pay, charged
              at cost), or switch on autopay so each cycle is handled for
              you.
            </p>
          </div>

          {announcements.length > 0 ? (
            <div className="card">
              <h2>Announcements from your board</h2>
              {announcements.map((a) => (
                <div key={a.id} style={{ marginBottom: "1rem" }}>
                  <h3 style={{ marginBottom: "0.25rem" }}>
                    {a.title}{" "}
                    <span
                      className="small muted"
                      style={{ fontWeight: 400 }}
                    >
                      {new Date(a.published_at).toLocaleDateString("en-US")}
                    </span>
                  </h3>
                  {a.body ? (
                    <p style={{ marginTop: 0, whiteSpace: "pre-wrap" }}>
                      {a.body}
                    </p>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}

          <div className="card">
            <h2>Your payment history</h2>
            {myPayments.length === 0 ? (
              <p className="muted">No payments recorded yet.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Unit</th>
                    <th>Method</th>
                    <th>Status</th>
                    <th>Total</th>
                    <th>Fee</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {myPayments.map((p) => (
                    <tr key={p.id}>
                      <td className="small">
                        {new Date(
                          p.received_at ?? p.created_at,
                        ).toLocaleDateString("en-US")}
                      </td>
                      <td>{unitById.get(p.unit_id)?.unit_label ?? ""}</td>
                      <td>
                        {p.method === "ach"
                          ? "Bank (ACH)"
                          : p.method === "check"
                            ? `Check${p.check_number ? ` #${p.check_number}` : ""}`
                            : p.method}
                      </td>
                      <td>
                        <span
                          className={
                            "badge " +
                            (p.status === "succeeded"
                              ? "ok"
                              : p.status === "failed" || p.status === "returned"
                                ? "error"
                                : "warn")
                          }
                        >
                          {p.status}
                        </span>
                      </td>
                      <td>{formatMoney(p.amount)}</td>
                      <td>{formatMoney(p.processing_fee)}</td>
                      <td>
                        <Link
                          href={`/a/${associationId}/portal/receipts/${p.id}`}
                        >
                          Receipt
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {summary ? (
            <div className="card">
              <h2>Budget &amp; reserve health</h2>
              <p className="muted small">
                Where the dues go, in the open — straight from the
                association&rsquo;s books, the same numbers the board
                sees.
              </p>
              <table>
                <tbody>
                  <tr>
                    <td>Operating fund</td>
                    <td>
                      {formatMoney(
                        Number(summary.funds.operating_balance),
                      )}
                    </td>
                  </tr>
                  <tr>
                    <td>Reserve fund</td>
                    <td>
                      {formatMoney(Number(summary.funds.reserve_balance))}
                    </td>
                  </tr>
                  {summary.reserve ? (
                    <tr>
                      <td>
                        Reserves vs. the reserve study (
                        {summary.reserve.study_type})
                      </td>
                      <td>
                        {summary.reserve.percent_funded !== null
                          ? `${Number(summary.reserve.percent_funded).toFixed(2)}% funded`
                          : "—"}
                        <span className="muted small">
                          {" "}
                          — {formatMoney(
                            Number(summary.reserve.reserve_balance),
                          )}{" "}
                          of{" "}
                          {formatMoney(
                            Number(summary.reserve.required_total),
                          )}{" "}
                          the study calls for
                          {summary.reserve.shortfall &&
                          Number(summary.reserve.shortfall) > 0
                            ? ` (${formatMoney(Number(summary.reserve.shortfall))} to go)`
                            : ""}
                        </span>
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
              {summary.budget.schedules.length > 0 ? (
                <>
                  <h3>Annual budget (dues)</h3>
                  <table>
                    <thead>
                      <tr>
                        <th>Schedule</th>
                        <th>Per unit</th>
                        <th>Per year</th>
                      </tr>
                    </thead>
                    <tbody>
                      {summary.budget.schedules.map((s, i) => (
                        <tr key={i}>
                          <td>
                            {s.name}
                            {s.special_assessment
                              ? " (special assessment)"
                              : ""}
                          </td>
                          <td>
                            {formatMoney(Number(s.amount_per_unit))} /{" "}
                            {s.cadence === "monthly" ? "month" : "quarter"}
                          </td>
                          <td>
                            {formatMoney(Number(s.annual_per_unit))} per
                            unit
                          </td>
                        </tr>
                      ))}
                      <tr>
                        <td>
                          <strong>All units, per year</strong>
                        </td>
                        <td></td>
                        <td>
                          <strong>
                            {formatMoney(
                              Number(summary.budget.annual_dues_total),
                            )}
                          </strong>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </>
              ) : null}
            </div>
          ) : null}

          <div className="card">
            <h2>Association documents</h2>
            <p className="muted small">
              The records your board has published for owners. Read-only —
              ask your board if something looks out of date.
            </p>
            {documents.length === 0 ? (
              <p className="muted">Nothing published yet.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Document</th>
                    <th>Kind</th>
                    <th>Posted</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {documents.map((d) => (
                    <tr key={d.id}>
                      <td>{d.title}</td>
                      <td>{DOC_LABELS[d.category] ?? d.category}</td>
                      <td className="small">
                        {new Date(d.posted_at).toLocaleDateString("en-US")}
                      </td>
                      <td>
                        {d.storage_key ? (
                          <a
                            href={`/a/${associationId}/documents/${d.id}/download`}
                          >
                            Download
                          </a>
                        ) : (
                          <span className="muted small">no file yet</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="card">
            <h2>Projects &amp; repairs</h2>
            {projects.length === 0 ? (
              <p className="muted">No projects on the board right now.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Project</th>
                    <th>Status</th>
                    <th>Date</th>
                  </tr>
                </thead>
                <tbody>
                  {projects.map((p) => (
                    <tr key={p.id}>
                      <td>
                        {p.title}
                        {p.note ? (
                          <div className="small muted">{p.note}</div>
                        ) : null}
                      </td>
                      <td>
                        <span
                          className={
                            "badge " +
                            (p.status === "completed"
                              ? "ok"
                              : p.status === "in_progress"
                                ? "warn"
                                : p.status === "on_hold"
                                  ? "error"
                                  : "")
                          }
                        >
                          {p.status.replace("_", " ")}
                        </span>
                      </td>
                      <td className="small">
                        {p.scheduled_date
                          ? new Date(
                              `${p.scheduled_date}T00:00:00`,
                            ).toLocaleDateString("en-US")
                          : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {directory.length > 0 ? (
            <div className="card">
              <h2>Your board</h2>
              <table>
                <tbody>
                  {directory.map((entry, i) => (
                    <tr key={i}>
                      <td>{entry.name ?? "—"}</td>
                      <td>
                        {entry.role.replace("_", " ")}
                        {entry.is_primary_contact ? (
                          <span className="muted small">
                            {" "}
                            · main contact
                          </span>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          <div className="card">
            <h2>Polls &amp; Votes</h2>
            {votes.length === 0 ? (
              <p className="muted">No polls or votes are open or recently closed.</p>
            ) : (
              votes.map((vote) => {
                const results = resultsByVote.get(vote.id);
                return (
                  <div key={vote.id} style={{ marginBottom: "1.5rem" }}>
                    <h3 style={{ marginBottom: "0.25rem" }}>{vote.question}</h3>
                    {vote.description ? (
                      <p className="muted" style={{ marginTop: 0 }}>
                        {vote.description}
                      </p>
                    ) : null}
                    <p className="small muted" style={{ marginTop: 0 }}>
                      {vote.status === "open"
                        ? `Open${vote.closes_at ? ` · closes ${new Date(vote.closes_at).toLocaleString("en-US")}` : ""}`
                        : "Closed"}
                      {results
                        ? ` · ${results.ballots_cast} of ${results.eligible_units} units have voted`
                        : ""}
                      {vote.exclude_delinquent
                        ? " · limited to owners who are current on dues"
                        : ""}
                    </p>

                    {vote.status === "open"
                      ? myOwners.map((owner) => {
                          const existing = ballotByVoteUnit.get(
                            `${vote.id}:${owner.unit_id}`,
                          );
                          const unit = unitById.get(owner.unit_id);
                          if (existing) {
                            return (
                              <p key={owner.id} className="small">
                                <strong>{unit?.unit_label}</strong>: you
                                voted <strong>{existing.choice}</strong> on{" "}
                                {new Date(existing.cast_at).toLocaleDateString(
                                  "en-US",
                                )}
                                .
                              </p>
                            );
                          }
                          return (
                            <form
                              key={owner.id}
                              action={castBound}
                              style={{ marginBottom: "0.75rem" }}
                            >
                              <input type="hidden" name="vote_id" value={vote.id} />
                              <input
                                type="hidden"
                                name="unit_id"
                                value={owner.unit_id}
                              />
                              <span className="small">
                                <strong>{unit?.unit_label}</strong>:
                              </span>{" "}
                              {vote.options.map((option) => (
                                <label
                                  key={option}
                                  style={{
                                    fontWeight: 400,
                                    display: "inline-block",
                                    marginRight: "0.75rem",
                                  }}
                                >
                                  <input
                                    type="radio"
                                    name="choice"
                                    value={option}
                                    required
                                    style={{ width: "auto", marginRight: "0.25rem" }}
                                  />
                                  {option}
                                </label>
                              ))}
                              <button className="btn secondary" type="submit">
                                Cast vote
                              </button>
                            </form>
                          );
                        })
                      : null}

                    {results?.totals ? (
                      <table>
                        <tbody>
                          {vote.options.map((option) => (
                            <tr key={option}>
                              <td>{option}</td>
                              <td>{results.totals?.[option] ?? 0} votes</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : vote.status === "open" ? (
                      <p className="small muted">
                        Results are published when the vote closes.
                      </p>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        </>
      )}
    </>
  );
}
