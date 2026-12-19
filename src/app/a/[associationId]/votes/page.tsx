import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import type { Ballot, Unit, Vote } from "@/lib/types";
import { createVote, deleteVote, setVoteStatus } from "./actions";

interface VoteResults {
  status: string;
  totals: Record<string, number> | null;
  ballots_cast: number;
  eligible_units: number;
}

export default async function VotesPage({
  params,
  searchParams,
}: {
  params: Promise<{ associationId: string }>;
  searchParams: Promise<{ error?: string; notice?: string }>;
}) {
  const { associationId } = await params;
  const { error, notice } = await searchParams;

  const board = await getBoardMembership(associationId);
  if (!board) notFound();

  const supabase = await createClient();
  const { data: votesData } = await supabase
    .from("votes")
    .select(
      "id, association_id, question, description, options, status, opens_at, closes_at, exclude_delinquent, created_by_user_id, created_at, closed_at",
    )
    .eq("association_id", associationId)
    .order("created_at", { ascending: false });
  const votes = (votesData ?? []) as unknown as Vote[];

  const { data: unitsData } = await supabase
    .from("units")
    .select("id, unit_label")
    .eq("association_id", associationId);
  const unitLabel = new Map(
    ((unitsData ?? []) as { id: string; unit_label: string }[]).map((u) => [
      u.id,
      u.unit_label,
    ]),
  );

  const createBound = createVote.bind(null, associationId);
  const statusBound = setVoteStatus.bind(null, associationId);
  const deleteBound = deleteVote.bind(null, associationId);

  const voteCards = await Promise.all(
    votes.map(async (vote) => {
      const { data: resultsData } = await supabase.rpc("get_vote_results", {
        p_vote_id: vote.id,
      });
      const results = resultsData as VoteResults | null;

      const { data: ballotsData } = await supabase
        .from("ballots")
        .select("id, vote_id, association_id, unit_id, choice, cast_by_user_id, cast_at")
        .eq("vote_id", vote.id)
        .order("cast_at", { ascending: true });
      const ballots = (ballotsData ?? []) as unknown as Ballot[];

      return { vote, results, ballots };
    }),
  );

  return (
    <>
      <h1>Polls &amp; Votes</h1>
      <p className="muted">
        Put a question to the owners. Each unit can vote only once,
        and the vote is cast by the unit&rsquo;s current owner.
        Owners see turnout while a vote is open and the totals
        once it closes; the board can always see who voted and how —
        that record belongs to the association. For board polls and
        general owner votes; not for statutory secret-ballot board
        elections.
      </p>
      {error ? <div className="notice error">{error}</div> : null}
      {notice ? <div className="notice info">{notice}</div> : null}

      <div className="card">
        <h2>New vote</h2>
        <form action={createBound}>
          <label htmlFor="question">Question</label>
          <input
            id="question"
            name="question"
            type="text"
            required
            placeholder="e.g. Approve the 2027 budget?"
          />
          <label htmlFor="description">Details (optional)</label>
          <input
            id="description"
            name="description"
            type="text"
            placeholder="Anything owners should know before voting"
          />
          <label htmlFor="options">Options — one per line</label>
          <textarea
            id="options"
            name="options"
            required
            rows={3}
            defaultValue={"Yes\nNo"}
          />
          <div className="grid">
            <div>
              <label htmlFor="opens_at">Opens at (optional)</label>
              <input id="opens_at" name="opens_at" type="datetime-local" />
            </div>
            <div>
              <label htmlFor="closes_at">Closes at (optional)</label>
              <input id="closes_at" name="closes_at" type="datetime-local" />
            </div>
          </div>
          <label style={{ fontWeight: 400 }}>
            <input
              type="checkbox"
              name="exclude_delinquent"
              style={{ width: "auto", marginRight: "0.5rem" }}
            />
            Only owners who are current on dues may vote (some
            associations&rsquo; bylaws require this — it is off by
            default)
          </label>
          <div className="btn-row">
            <button className="btn" type="submit">
              Create draft vote
            </button>
          </div>
          <p className="small muted">
            A vote starts as a draft. Review it below, then open it —
            opening is what lets owners cast ballots in their portal.
          </p>
        </form>
      </div>

      {voteCards.map(({ vote, results, ballots }) => {
        return (
          <div className="card" key={vote.id}>
            <h2 style={{ marginTop: 0 }}>
              {vote.question}{" "}
              <span
                className={
                  "badge " +
                  (vote.status === "open"
                    ? "ok"
                    : vote.status === "closed"
                      ? "warn"
                      : "error")
                }
              >
                {vote.status}
              </span>
            </h2>
            {vote.description ? (
              <p className="muted" style={{ marginTop: 0 }}>
                {vote.description}
              </p>
            ) : null}
            <p className="small muted">
              {results
                ? `${results.ballots_cast} of ${results.eligible_units} units have voted`
                : ""}
              {vote.exclude_delinquent
                ? " · limited to owners current on dues"
                : ""}
              {vote.closes_at
                ? ` · closes ${new Date(vote.closes_at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}`
                : ""}
              {vote.closed_at
                ? ` · closed ${new Date(vote.closed_at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}`
                : ""}
            </p>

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
            ) : null}

            {ballots.length > 0 ? (
              <details>
                <summary>Ballots on record ({ballots.length})</summary>
                <table>
                  <thead>
                    <tr>
                      <th>Unit</th>
                      <th>Choice</th>
                      <th>Cast</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ballots.map((b) => (
                      <tr key={b.id}>
                        <td>{unitLabel.get(b.unit_id) ?? ""}</td>
                        <td>{b.choice}</td>
                        <td className="small">
                          {new Date(b.cast_at).toLocaleString("en-US", {
                            dateStyle: "medium",
                            timeStyle: "short",
                          })}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
            ) : null}

            <div className="btn-row" style={{ marginTop: "0.75rem" }}>
              {vote.status === "draft" ? (
                <>
                  <form action={statusBound}>
                    <input type="hidden" name="vote_id" value={vote.id} />
                    <input type="hidden" name="status" value="open" />
                    <button className="btn" type="submit">
                      Open the vote
                    </button>
                  </form>
                  <form action={deleteBound}>
                    <input type="hidden" name="vote_id" value={vote.id} />
                    <button className="btn danger" type="submit">
                      Delete draft
                    </button>
                  </form>
                </>
              ) : null}
              {vote.status === "open" ? (
                <form action={statusBound}>
                  <input type="hidden" name="vote_id" value={vote.id} />
                  <input type="hidden" name="status" value="closed" />
                  <button className="btn" type="submit">
                    Close the vote &amp; publish results
                  </button>
                </form>
              ) : null}
            </div>
          </div>
        );
      })}

      {votes.length === 0 ? (
        <div className="card">
          <p className="muted">No votes yet. Create the first one above.</p>
        </div>
      ) : null}
    </>
  );
}
