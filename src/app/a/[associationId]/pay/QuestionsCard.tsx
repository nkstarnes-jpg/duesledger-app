import { createClient } from "@/lib/supabase/server";
import type {
  BoardQuestion,
  BoardQuestionAnswer,
  Owner,
  OwnerQuestion,
  Unit,
} from "@/lib/types";
import { answerBoardQuestion, askBoardQuestion } from "./actions";

function fmtDate(iso: string) {
  return new Date(iso).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

/**
 * Questions for one unit, on the owner's Pay dues page — both
 * directions, each as private as the database keeps it:
 *
 *  - "From your board": questions the board sent every owner. This
 *    unit answers once, in its own words. The owner sees the
 *    question and their own answer — never another unit's answer,
 *    never a count (RLS returns only this unit's answer rows; the
 *    privacy is the database's, not this component's).
 *  - "Ask the board": the owner's private door to the board, shown
 *    only when the board's switch is on AND email sending is ready
 *    (the helper text promises email replies — the door does not
 *    open until that promise is true). The owner's past questions
 *    and the board's answers stay visible here either way.
 */
export default async function QuestionsCard({
  associationId,
  owner,
  unit,
  askOpen,
}: {
  associationId: string;
  owner: Owner;
  unit: Unit | null;
  askOpen: boolean;
}) {
  const supabase = await createClient();

  const { data: bqData } = await supabase
    .from("board_questions")
    .select(
      "id, association_id, question, status, created_by_user_id, created_at, closed_at",
    )
    .eq("association_id", associationId)
    .order("created_at", { ascending: false })
    .limit(10);
  const boardQuestions = (bqData ?? []) as unknown as BoardQuestion[];

  const { data: myAnswersData } = await supabase
    .from("board_question_answers")
    .select(
      "id, association_id, board_question_id, unit_id, owner_id, answered_by_user_id, answer, created_at",
    )
    .eq("association_id", associationId)
    .eq("unit_id", owner.unit_id);
  const myAnswers = (myAnswersData ?? []) as unknown as BoardQuestionAnswer[];
  const myAnswerByQuestion = new Map(
    myAnswers.map((a) => [a.board_question_id, a]),
  );

  const { data: oqData } = await supabase
    .from("owner_questions")
    .select(
      "id, association_id, unit_id, owner_id, asked_by_user_id, question, status, reply, replied_by_user_id, replied_at, board_read_at, created_at",
    )
    .eq("association_id", associationId)
    .eq("unit_id", owner.unit_id)
    .order("created_at", { ascending: false });
  const myQuestions = (oqData ?? []) as unknown as OwnerQuestion[];
  const openCount = myQuestions.filter((q) => q.status === "open").length;

  // Broadcast questions worth showing this unit: still open (it can
  // answer), or closed ones it did answer (its record). A closed
  // question it never answered is simply gone — no noise.
  const visibleBroadcasts = boardQuestions.filter(
    (bq) => bq.status === "open" || myAnswerByQuestion.has(bq.id),
  );

  if (visibleBroadcasts.length === 0 && myQuestions.length === 0 && !askOpen) {
    return null;
  }

  const askBound = askBoardQuestion.bind(null, associationId);
  const answerBound = answerBoardQuestion.bind(null, associationId);
  const unitName = unit?.unit_label ?? "Your unit";

  return (
    <div className="card">
      <h2 style={{ marginTop: 0 }}>Questions — {unitName}</h2>

      {visibleBroadcasts.length > 0 ? (
        <>
          <h3>From your board</h3>
          {visibleBroadcasts.map((bq) => {
            const mine = myAnswerByQuestion.get(bq.id);
            return (
              <div
                key={bq.id}
                style={{
                  borderTop: "1px solid var(--border, #ddd)",
                  padding: "0.75rem 0",
                }}
              >
                <p style={{ margin: 0 }}>
                  <strong>{bq.question}</strong>{" "}
                  <span className="muted small">· {fmtDate(bq.created_at)}</span>
                </p>
                {mine ? (
                  <>
                    <p className="small muted" style={{ margin: "0.35rem 0 0" }}>
                      Your answer (only the board can see it):
                    </p>
                    <p style={{ margin: "0.2rem 0 0" }}>{mine.answer}</p>
                    {bq.status === "closed" ? (
                      <p className="small muted">
                        This question is closed now.
                      </p>
                    ) : null}
                  </>
                ) : (
                  <form action={answerBound} style={{ marginTop: "0.4rem" }}>
                    <input type="hidden" name="unit_id" value={owner.unit_id} />
                    <input
                      type="hidden"
                      name="board_question_id"
                      value={bq.id}
                    />
                    <label htmlFor={`answer-${bq.id}`}>
                      Your answer — only the board sees it
                    </label>
                    <textarea
                      id={`answer-${bq.id}`}
                      name="answer"
                      required
                      rows={3}
                      placeholder="In your own words"
                    />
                    <div className="btn-row">
                      <button className="btn secondary" type="submit">
                        Send answer
                      </button>
                    </div>
                  </form>
                )}
              </div>
            );
          })}
        </>
      ) : null}

      <h3>Ask the board</h3>
      {askOpen ? (
        <>
          <p className="small muted">
            Questions about dues, records, or upcoming dates. The board reviews questions together and replies by email.
          </p>
          {openCount >= 2 ? (
            <p className="muted">
              Your unit has two questions waiting for the board. Once
              the board answers one, you can ask another.
            </p>
          ) : (
            <form action={askBound}>
              <input type="hidden" name="unit_id" value={owner.unit_id} />
              <label htmlFor={`ask-${owner.id}`}>Your question</label>
              <textarea
                id={`ask-${owner.id}`}
                name="question"
                required
                rows={3}
                placeholder="Ask in plain words — only the board will see it"
              />
              <div className="btn-row">
                <button className="btn" type="submit">
                  Send question
                </button>
              </div>
            </form>
          )}
        </>
      ) : (
        <p className="muted">
          The question door is closed right now — your board is not
          taking questions here at the moment.
        </p>
      )}

      {myQuestions.length > 0 ? (
        <>
          <h4>Your questions</h4>
          {myQuestions.map((q) => (
            <div
              key={q.id}
              style={{
                borderTop: "1px solid var(--border, #ddd)",
                padding: "0.6rem 0",
              }}
            >
              <p style={{ margin: 0 }}>
                {q.question}{" "}
                <span
                  className={
                    "badge " + (q.status === "open" ? "warn" : "ok")
                  }
                >
                  {q.status === "open" ? "Waiting for the board" : "Answered"}
                </span>
              </p>
              <p className="small muted" style={{ margin: "0.2rem 0 0" }}>
                Asked {fmtDate(q.created_at)}
              </p>
              {q.status === "answered" ? (
                <div
                  style={{
                    background: "var(--surface-muted, #f6f6f6)",
                    borderRadius: "8px",
                    padding: "0.6rem 0.8rem",
                    marginTop: "0.4rem",
                  }}
                >
                  <p className="small muted" style={{ margin: 0 }}>
                    The board answered
                    {q.replied_at ? ` · ${fmtDate(q.replied_at)}` : ""} —
                    this question is closed.
                  </p>
                  <p style={{ margin: "0.3rem 0 0" }}>{q.reply}</p>
                </div>
              ) : null}
            </div>
          ))}
        </>
      ) : null}
    </div>
  );
}
