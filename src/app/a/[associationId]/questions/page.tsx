import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { emailSendingReady } from "@/lib/email/provider";
import type {
  BoardQuestion,
  BoardQuestionAnswer,
  OwnerQuestion,
} from "@/lib/types";
import {
  askOwners,
  closeBoardQuestion,
  markQuestionRead,
  replyToQuestion,
  setQuestionsEnabled,
} from "./actions";

function fmtDate(iso: string) {
  return new Date(iso).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

export default async function QuestionsPage({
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
  const emailReady = emailSendingReady();

  const { data: assocData } = await supabase
    .from("associations")
    .select("display_name, questions_enabled")
    .eq("id", associationId)
    .maybeSingle();
  const questionsEnabled = assocData?.questions_enabled === true;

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

  const { data: ownersData } = await supabase
    .from("owners")
    .select("id, display_name")
    .eq("association_id", associationId);
  const ownerName = new Map(
    ((ownersData ?? []) as { id: string; display_name: string }[]).map(
      (o) => [o.id, o.display_name],
    ),
  );

  const { data: profilesData } = await supabase
    .from("profiles")
    .select("id, full_name");
  const profileName = new Map(
    ((profilesData ?? []) as { id: string; full_name: string }[]).map(
      (p) => [p.id, p.full_name],
    ),
  );

  const { data: oqData } = await supabase
    .from("owner_questions")
    .select(
      "id, association_id, unit_id, owner_id, asked_by_user_id, question, status, reply, replied_by_user_id, replied_at, board_read_at, created_at",
    )
    .eq("association_id", associationId)
    .order("created_at", { ascending: false });
  const ownerQuestions = (oqData ?? []) as unknown as OwnerQuestion[];
  const unreadCount = ownerQuestions.filter(
    (q) => q.status === "open" && q.board_read_at === null,
  ).length;

  const { data: bqData } = await supabase
    .from("board_questions")
    .select(
      "id, association_id, question, status, created_by_user_id, created_at, closed_at",
    )
    .eq("association_id", associationId)
    .order("created_at", { ascending: false });
  const boardQuestions = (bqData ?? []) as unknown as BoardQuestion[];

  const { data: answersData } = await supabase
    .from("board_question_answers")
    .select(
      "id, association_id, board_question_id, unit_id, owner_id, answered_by_user_id, answer, created_at",
    )
    .eq("association_id", associationId)
    .order("created_at", { ascending: true });
  const answers = (answersData ?? []) as unknown as BoardQuestionAnswer[];
  const answersByQuestion = new Map<string, BoardQuestionAnswer[]>();
  for (const a of answers) {
    const list = answersByQuestion.get(a.board_question_id) ?? [];
    list.push(a);
    answersByQuestion.set(a.board_question_id, list);
  }

  const switchBound = setQuestionsEnabled.bind(null, associationId);
  const replyBound = replyToQuestion.bind(null, associationId);
  const readBound = markQuestionRead.bind(null, associationId);
  const askOwnersBound = askOwners.bind(null, associationId);
  const closeBound = closeBoardQuestion.bind(null, associationId);

  return (
    <>
      <h1>Questions</h1>
      <p className="muted">
        Two quiet doors, neither of them a comment section. Owners can
        ask the board a question privately — only that owner and the
        board ever see it, one answer closes it. And the board can ask
        every owner a question — the answers come back to the board
        only, so owners answer honestly instead of performing for the
        neighbors.
      </p>
      {error ? <div className="notice error">{error}</div> : null}
      {notice ? <div className="notice info">{notice}</div> : null}

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Questions from owners</h2>
        <p className="muted">
          {questionsEnabled
            ? "Owner questions are ON — owners can ask from their Pay dues page."
            : "Owner questions are OFF — owners do not see the Ask the board door."}
          {unreadCount > 0
            ? ` ${unreadCount} ${unreadCount === 1 ? "question is" : "questions are"} new.`
            : ""}
        </p>
        {!emailReady ? (
          <p className="notice warn">
            Email is still being set up for DuesLedger, so the owner
            door stays closed even with the switch on — the board&rsquo;s
            replies are promised by email, and the door does not open
            until that promise is true. Your switch choice is saved and
            takes effect on its own when email is ready.
          </p>
        ) : null}
        <form action={switchBound}>
          <input
            type="hidden"
            name="enabled"
            value={questionsEnabled ? "false" : "true"}
          />
          <div className="btn-row">
            <button className="btn secondary" type="submit">
              {questionsEnabled
                ? "Turn owner questions off"
                : "Turn owner questions on"}
            </button>
          </div>
        </form>

        {ownerQuestions.length === 0 ? (
          <p className="muted" style={{ marginTop: "1rem" }}>
            No owner has asked a question yet.
          </p>
        ) : (
          ownerQuestions.map((q) => (
            <div
              key={q.id}
              style={{
                borderTop: "1px solid var(--border, #ddd)",
                padding: "0.9rem 0",
                marginTop: "0.9rem",
              }}
            >
              <p style={{ margin: 0 }}>
                <strong>{unitLabel.get(q.unit_id) ?? "Unit"}</strong>
                {" — "}
                {ownerName.get(q.owner_id) ?? "Owner"}
                <span className="muted small">
                  {" · "}
                  {fmtDate(q.created_at)}
                </span>{" "}
                <span
                  className={
                    "badge " + (q.status === "open" ? "warn" : "ok")
                  }
                >
                  {q.status === "open" ? "Open" : "Answered"}
                </span>
                {q.status === "open" && q.board_read_at === null ? (
                  <>
                    {" "}
                    <span className="badge error">New</span>
                  </>
                ) : null}
              </p>
              <p style={{ margin: "0.4rem 0" }}>{q.question}</p>
              {q.status === "answered" ? (
                <div
                  style={{
                    background: "var(--surface-muted, #f6f6f6)",
                    borderRadius: "8px",
                    padding: "0.6rem 0.8rem",
                  }}
                >
                  <p className="small muted" style={{ margin: 0 }}>
                    Answered by{" "}
                    {q.replied_by_user_id
                      ? (profileName.get(q.replied_by_user_id) ?? "a board member")
                      : "a board member"}
                    {q.replied_at ? ` · ${fmtDate(q.replied_at)}` : ""} —
                    this question is closed.
                  </p>
                  <p style={{ margin: "0.3rem 0 0" }}>{q.reply}</p>
                </div>
              ) : (
                <>
                  <form action={replyBound}>
                    <input type="hidden" name="question_id" value={q.id} />
                    <label htmlFor={`reply-${q.id}`}>Your answer</label>
                    <textarea
                      id={`reply-${q.id}`}
                      name="reply"
                      required
                      rows={3}
                      placeholder="One answer, in plain words — sending it closes the question"
                    />
                    <div className="btn-row">
                      <button className="btn" type="submit">
                        Send reply &amp; close
                      </button>
                    </div>
                  </form>
                  {q.board_read_at === null ? (
                    <form action={readBound} style={{ marginTop: "0.4rem" }}>
                      <input type="hidden" name="question_id" value={q.id} />
                      <button className="btn secondary" type="submit">
                        Mark as read
                      </button>
                    </form>
                  ) : null}
                </>
              )}
            </div>
          ))
        )}
      </div>

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Ask the owners</h2>
        <p className="muted">
          Send one question to every owner. Each unit answers once, in
          its own words. Only the board sees the answers — owners never
          see each other&rsquo;s, and there are no totals shown to
          owners. That is what keeps it honest, and quiet.
        </p>
        <form action={askOwnersBound}>
          <label htmlFor="board-question">Question for every owner</label>
          <textarea
            id="board-question"
            name="question"
            required
            rows={3}
            placeholder="e.g. Are guests using parking spots that should be for owners?"
          />
          <div className="btn-row">
            <button className="btn" type="submit">
              Send to all owners
            </button>
          </div>
        </form>

        {boardQuestions.length === 0 ? (
          <p className="muted" style={{ marginTop: "1rem" }}>
            The board has not asked the owners anything yet.
          </p>
        ) : (
          boardQuestions.map((bq) => {
            const list = answersByQuestion.get(bq.id) ?? [];
            return (
              <div
                key={bq.id}
                style={{
                  borderTop: "1px solid var(--border, #ddd)",
                  padding: "0.9rem 0",
                  marginTop: "0.9rem",
                }}
              >
                <p style={{ margin: 0 }}>
                  <strong>{bq.question}</strong>{" "}
                  <span
                    className={
                      "badge " + (bq.status === "open" ? "ok" : "warn")
                    }
                  >
                    {bq.status}
                  </span>
                </p>
                <p className="small muted" style={{ margin: "0.3rem 0" }}>
                  Asked {fmtDate(bq.created_at)}
                  {bq.closed_at
                    ? ` · closed ${fmtDate(bq.closed_at)}`
                    : ""}{" "}
                  · {list.length}{" "}
                  {list.length === 1 ? "answer" : "answers"} so far (only
                  the board can see these)
                </p>
                {list.length > 0 ? (
                  <table>
                    <thead>
                      <tr>
                        <th>Unit</th>
                        <th>Owner</th>
                        <th>Answer</th>
                        <th>When</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.map((a) => (
                        <tr key={a.id}>
                          <td>{unitLabel.get(a.unit_id) ?? ""}</td>
                          <td>{ownerName.get(a.owner_id) ?? ""}</td>
                          <td>{a.answer}</td>
                          <td className="small">{fmtDate(a.created_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : null}
                {bq.status === "open" ? (
                  <form action={closeBound} style={{ marginTop: "0.5rem" }}>
                    <input type="hidden" name="question_id" value={bq.id} />
                    <button className="btn secondary" type="submit">
                      Close this question
                    </button>
                  </form>
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </>
  );
}
