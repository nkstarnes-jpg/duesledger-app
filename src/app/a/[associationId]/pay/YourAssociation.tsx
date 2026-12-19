import { createClient } from "@/lib/supabase/server";
import { formatMoney } from "@/lib/format";
import type {
  Announcement,
  AssociationDocument,
  Ballot,
  BoardDirectoryEntry,
  OwnerAssociationSummary,
  Project,
  Unit,
  Vote,
} from "@/lib/types";
import { castBallot } from "../portal/actions";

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

/**
 * "Your association" — everything My portal used to carry, now living
 * under the one pay door: announcements, the budget & reserve picture,
 * the documents the board published for owners, projects, the board
 * directory, and polls & votes. All reads are the same member-gated
 * rows and RPCs the portal used; nothing here shows another unit's
 * money or a board member's email.
 */
export default async function YourAssociation({
  associationId,
  myUnitIds,
  unitById,
}: {
  associationId: string;
  myUnitIds: string[];
  unitById: Map<string, Unit>;
}) {
  const supabase = await createClient();
  const unitFilter =
    myUnitIds.length > 0
      ? myUnitIds
      : ["00000000-0000-0000-0000-000000000000"];

  const { data: announcementsData } = await supabase
    .from("announcements")
    .select(
      "id, association_id, title, body, published_at, created_by_user_id, created_at, updated_at",
    )
    .eq("association_id", associationId)
    .order("published_at", { ascending: false })
    .limit(10);
  const announcements = (announcementsData ?? []) as unknown as Announcement[];

  const { data: summaryData } = await supabase.rpc(
    "get_owner_association_summary",
    { p_association_id: associationId },
  );
  const summary = (summaryData as OwnerAssociationSummary | null) ?? null;

  const { data: docsData } = await supabase
    .from("documents")
    .select(
      "id, association_id, category, title, storage_key, file_name, visibility, posted_at, redacted, created_at",
    )
    .eq("association_id", associationId)
    .eq("visibility", "owners")
    .order("posted_at", { ascending: false });
  const documents = (docsData ?? []) as unknown as AssociationDocument[];

  const { data: projectsData } = await supabase
    .from("projects")
    .select(
      "id, association_id, title, status, scheduled_date, note, created_by_user_id, created_at, updated_at",
    )
    .eq("association_id", associationId)
    .order("created_at", { ascending: false });
  const projects = (projectsData ?? []) as unknown as Project[];

  const { data: directoryData } = await supabase.rpc("get_board_directory", {
    p_association_id: associationId,
  });
  const directory = (directoryData as BoardDirectoryEntry[] | null) ?? [];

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
    .in("unit_id", unitFilter);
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

  const castBound = castBallot.bind(null, associationId);

  return (
    <>
      <h2 style={{ marginTop: "2rem" }}>Your association</h2>

      {announcements.length > 0 ? (
        <div className="card">
          <h2>Announcements from your board</h2>
          {announcements.map((a) => (
            <div key={a.id} style={{ marginBottom: "1rem" }}>
              <h3 style={{ marginBottom: "0.25rem" }}>
                {a.title}{" "}
                <span className="small muted" style={{ fontWeight: 400 }}>
                  {new Date(a.published_at).toLocaleDateString("en-US")}
                </span>
              </h3>
              {a.body ? (
                <p style={{ marginTop: 0, whiteSpace: "pre-wrap" }}>{a.body}</p>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {summary ? (
        <div className="card">
          <h2>Budget &amp; reserve health</h2>
          <p className="muted small">
            Where the dues go, in the open — the cash actually in each
            fund, the same numbers the board sees.
          </p>
          <table>
            <tbody>
              <tr>
                <td>Operating fund (cash)</td>
                <td>{formatMoney(Number(summary.funds.operating_balance))}</td>
              </tr>
              <tr>
                <td>Reserve fund (cash)</td>
                <td>{formatMoney(Number(summary.funds.reserve_balance))}</td>
              </tr>
              {summary.reserve ? (
                <tr>
                  <td>
                    Reserves vs. the reserve study ({summary.reserve.study_type})
                  </td>
                  {Number(summary.reserve.required_total) === 0 ? (
                    <td>
                      The study&rsquo;s parts aren&rsquo;t entered yet —
                      add them under Reserves to see the target.
                    </td>
                  ) : (
                    <td>
                      {summary.reserve.percent_funded !== null
                        ? `${Number(summary.reserve.percent_funded).toFixed(2)}% funded`
                        : "—"}
                      <span className="muted small">
                        {" "}
                        — {formatMoney(Number(summary.reserve.reserve_balance))}{" "}
                        of {formatMoney(Number(summary.reserve.required_total))}{" "}
                        the study calls for
                        {summary.reserve.shortfall &&
                        Number(summary.reserve.shortfall) > 0
                          ? ` (${formatMoney(Number(summary.reserve.shortfall))} to go)`
                          : ""}
                      </span>
                    </td>
                  )}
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
                        {s.special_assessment ? " (special assessment)" : ""}
                      </td>
                      <td>
                        {formatMoney(Number(s.amount_per_unit))} /{" "}
                        {s.cadence === "monthly" ? "month" : "quarter"}
                      </td>
                      <td>{formatMoney(Number(s.annual_per_unit))} per unit</td>
                    </tr>
                  ))}
                  <tr>
                    <td>
                      <strong>All units, per year</strong>
                    </td>
                    <td></td>
                    <td>
                      <strong>
                        {formatMoney(Number(summary.budget.annual_dues_total))}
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
        <h2>Documents</h2>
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
                      <a href={`/a/${associationId}/documents/${d.id}/download`}>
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
                    {p.note ? <div className="small muted">{p.note}</div> : null}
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
                      ? new Date(`${p.scheduled_date}T00:00:00`).toLocaleDateString("en-US")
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
                      <span className="muted small"> · main contact</span>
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
                    ? `Open${vote.closes_at ? ` · closes ${new Date(vote.closes_at).toLocaleString("en-US", { timeZoneName: "short" })}` : ""}`
                    : "Closed"}
                  {results
                    ? ` · ${results.ballots_cast} of ${results.eligible_units} units have voted`
                    : ""}
                  {vote.exclude_delinquent
                    ? " · limited to owners who are current on dues"
                    : ""}
                </p>

                {vote.status === "open"
                  ? myUnitIds.map((unitId) => {
                      const existing = ballotByVoteUnit.get(`${vote.id}:${unitId}`);
                      const unit = unitById.get(unitId);
                      if (existing) {
                        return (
                          <p key={unitId} className="small">
                            <strong>{unit?.unit_label}</strong>: you voted{" "}
                            <strong>{existing.choice}</strong> on{" "}
                            {new Date(existing.cast_at).toLocaleDateString("en-US")}.
                          </p>
                        );
                      }
                      return (
                        <form
                          key={unitId}
                          action={castBound}
                          style={{ marginBottom: "0.75rem" }}
                        >
                          <input type="hidden" name="vote_id" value={vote.id} />
                          <input type="hidden" name="unit_id" value={unitId} />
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
                      {vote.options.map((option) => {
                        const count = results.totals?.[option] ?? 0;
                        return (
                          <tr key={option}>
                            <td>{option}</td>
                            <td>
                              {count} {count === 1 ? "vote" : "votes"}
                            </td>
                          </tr>
                        );
                      })}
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
  );
}
