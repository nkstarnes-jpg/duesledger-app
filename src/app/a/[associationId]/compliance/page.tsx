import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { ensureComplianceSynced } from "@/lib/compliance";
import type {
  ComplianceDeadline,
  DeadlineReminderSend,
  DeadlineType,
} from "@/lib/types";
import {
  addDeadline,
  completeDeadline,
  deleteDeadline,
  generateReminders,
  saveBuildingFacts,
  syncDeadlines,
} from "./actions";

const TYPE_LABELS: Record<DeadlineType, string> = {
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

export default async function CompliancePage({
  params,
  searchParams,
}: {
  params: Promise<{ associationId: string }>;
  searchParams: Promise<{ error?: string; notice?: string }>;
}) {
  const { associationId } = await params;
  const sp = await searchParams;

  const board = await getBoardMembership(associationId);
  if (!board) notFound();

  // Keep the calendar current before reading it: derive any deadline
  // the facts now support (and drop any they no longer do), wherever
  // the fact was saved. The sync is idempotent and never throws, so a
  // failed sync just leaves the last good calendar on screen.
  await ensureComplianceSynced(associationId);

  const supabase = await createClient();

  const { data: assocData } = await supabase
    .from("associations")
    .select(
      "buildings_stories_max, buildings_stories_verified_at, milestone_inspection_due_date, state_of_incorporation, fiscal_year_start_month",
    )
    .eq("id", associationId)
    .maybeSingle();
  const assoc = assocData as unknown as {
    buildings_stories_max: number | null;
    buildings_stories_verified_at: string | null;
    milestone_inspection_due_date: string | null;
    state_of_incorporation: string | null;
    fiscal_year_start_month: number;
  } | null;

  const { data: deadlinesData } = await supabase
    .from("compliance_deadlines")
    .select(
      "id, association_id, deadline_type, due_date, source, source_ref, status, reminder_schedule, completed_at, completed_by_user_id, created_by_user_id, created_at",
    )
    .eq("association_id", associationId)
    .order("due_date", { ascending: true });
  const deadlines = (deadlinesData ?? []) as unknown as ComplianceDeadline[];
  const open = deadlines.filter((d) => d.status !== "done");
  const done = deadlines.filter((d) => d.status === "done");

  const { data: sendsData } = await supabase
    .from("deadline_reminder_sends")
    .select("id, association_id, deadline_id, days_before, recipient_roles, sent_at")
    .eq("association_id", associationId)
    .order("sent_at", { ascending: false })
    .limit(20);
  const sends = (sendsData ?? []) as unknown as DeadlineReminderSend[];
  const deadlineById = new Map(deadlines.map((d) => [d.id, d]));

  // Does a SIRS study with a next due date exist? That study is where
  // the SIRS deadline comes from — the gate section below says so in
  // plain words when the gate is open but the study is missing.
  const { data: sirsData } = await supabase
    .from("reserve_studies")
    .select("id")
    .eq("association_id", associationId)
    .eq("study_type", "sirs")
    .not("next_due_date", "is", null)
    .limit(1);
  const hasSirsStudy = (sirsData ?? []).length > 0;

  const gateOpen =
    (assoc?.buildings_stories_max ?? 0) >= 3 &&
    assoc?.buildings_stories_verified_at != null;

  const syncBound = syncDeadlines.bind(null, associationId);
  const factsBound = saveBuildingFacts.bind(null, associationId);
  const addBound = addDeadline.bind(null, associationId);
  const completeBound = completeDeadline.bind(null, associationId);
  const deleteBound = deleteDeadline.bind(null, associationId);
  const remindersBound = generateReminders.bind(null, associationId);

  return (
    <>
      <h1>Compliance calendar</h1>
      <p className="muted">
        The dates that matter for this association — each one derived
        from the association&rsquo;s own facts or entered by the board
        with its source. <strong>Not legal advice.</strong> DuesLedger
        tracks dates and reminds the board; it does not tell you what
        the law requires.
      </p>
      {sp.error ? <div className="notice error">{sp.error}</div> : null}
      {sp.notice ? <div className="notice info">{sp.notice}</div> : null}

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Building facts (SIRS &amp; milestone gate)</h2>
        <p className="muted small">
          Florida&rsquo;s structural integrity reserve study (SIRS) and
          milestone inspection duties apply to buildings of 3 or more
          stories. Those deadlines can appear on this calendar{" "}
          <strong>only</strong> when the board has verified the story
          count — an unverified building seeds nothing, on purpose.
          Verification lets the dates show; the dates themselves come
          from the reserve study and the milestone date entered below.
          {assoc?.buildings_stories_verified_at ? (
            <>
              {" "}
              Currently verified on{" "}
              {new Date(
                assoc.buildings_stories_verified_at,
              ).toLocaleDateString("en-US")}{" "}
              at {assoc.buildings_stories_max} stories — the gate is{" "}
              {gateOpen ? "open" : "closed"}.
            </>
          ) : (
            <> Currently unverified — the gate is closed.</>
          )}
        </p>
        <form action={factsBound}>
          <div className="btn-row">
            <label>
              Tallest building (stories){" "}
              <input
                type="number"
                name="stories"
                min={0}
                defaultValue={assoc?.buildings_stories_max ?? ""}
                style={{ width: "6rem" }}
              />
            </label>
            <label>
              Milestone inspection due{" "}
              <input
                type="date"
                name="milestone_due"
                defaultValue={assoc?.milestone_inspection_due_date ?? ""}
              />
            </label>
            <label style={{ fontWeight: 400 }}>
              <input
                type="checkbox"
                name="verified"
                defaultChecked={assoc?.buildings_stories_verified_at != null}
                style={{ width: "auto" }}
              />{" "}
              The board has verified these facts
            </label>
            <button className="btn secondary" type="submit">
              Save facts &amp; re-sync
            </button>
          </div>
        </form>
        {gateOpen && !hasSirsStudy ? (
          <p className="notice info">
            No SIRS study on file yet. Record one under Reserves and its
            due date will appear here on its own.
          </p>
        ) : null}
        {gateOpen && !assoc?.milestone_inspection_due_date ? (
          <p className="notice info">
            No milestone inspection date entered yet. Add it in Building
            facts above and it will appear here on its own.
          </p>
        ) : null}
      </div>

      <div className="card">
        <div className="btn-row" style={{ marginTop: 0 }}>
          <form action={syncBound}>
            <button className="btn secondary" type="submit">
              Re-check the deadlines
            </button>
          </form>
          <form action={remindersBound}>
            <button className="btn secondary" type="submit">
              Generate due reminders
            </button>
          </form>
        </div>
        <h2>Open deadlines</h2>
        {open.length === 0 ? (
          <p className="muted">
            Nothing open. Re-check the deadlines, or add a deadline below.
          </p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Due</th>
                <th>What</th>
                <th>Status</th>
                <th>Where the date comes from</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {open.map((d) => (
                <tr key={d.id}>
                  <td className="small">
                    {new Date(`${d.due_date}T00:00:00`).toLocaleDateString(
                      "en-US",
                    )}
                  </td>
                  <td>{TYPE_LABELS[d.deadline_type] ?? d.deadline_type}</td>
                  <td>
                    <span className={"badge " + (STATUS_BADGE[d.status] ?? "")}>
                      {d.status.replace("_", " ")}
                    </span>
                  </td>
                  <td className="small muted">{d.source}</td>
                  <td>
                    <span className="btn-row">
                      <form action={completeBound}>
                        <input type="hidden" name="deadline_id" value={d.id} />
                        <button className="btn secondary" type="submit">
                          Done
                        </button>
                      </form>
                      <form action={deleteBound}>
                        <input type="hidden" name="deadline_id" value={d.id} />
                        <button className="btn secondary" type="submit">
                          Remove
                        </button>
                      </form>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="small muted">
          Every date above carries its source. Not legal advice.
        </p>
      </div>

      <div className="grid">
        <div className="card">
          <h2>Add a deadline</h2>
          <p className="muted small">
            For dates the engine cannot derive — the annual meeting in
            your bylaws, an insurance renewal, a contract date. The
            source is required: where does this date come from?
          </p>
          <form action={addBound}>
            <p>
              <label>
                Kind{" "}
                <select name="deadline_type" required defaultValue="custom">
                  {Object.entries(TYPE_LABELS).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            </p>
            <p>
              <label>
                Due date{" "}
                <input type="date" name="due_date" required />
              </label>
            </p>
            <p>
              <label>
                Source{" "}
                <input
                  type="text"
                  name="source"
                  required
                  placeholder="e.g. Bylaws Art. IV — annual meeting"
                  style={{ width: "100%" }}
                />
              </label>
            </p>
            <button className="btn" type="submit">
              Add deadline
            </button>
          </form>
        </div>

        <div className="card">
          <h2>Reminder log</h2>
          <p className="muted small">
            Reminders line up here — 90, 30, and 7 days before each
            deadline, one per deadline per threshold, never twice. The
            nightly job emails board members from this queue.
          </p>
          {sends.length === 0 ? (
            <p className="muted">No reminders generated yet.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Queued</th>
                  <th>Deadline</th>
                  <th>Nag</th>
                </tr>
              </thead>
              <tbody>
                {sends.map((s) => (
                  <tr key={s.id}>
                    <td className="small">
                      {new Date(s.sent_at).toLocaleDateString("en-US")}
                    </td>
                    <td className="small">
                      {deadlineById.get(s.deadline_id)
                        ? TYPE_LABELS[
                            deadlineById.get(s.deadline_id)!.deadline_type
                          ]
                        : "—"}
                    </td>
                    <td>{s.days_before} days before</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {done.length > 0 ? (
            <>
              <h3>Completed</h3>
              <ul className="small muted">
                {done.map((d) => (
                  <li key={d.id}>
                    {TYPE_LABELS[d.deadline_type] ?? d.deadline_type} — due{" "}
                    {new Date(`${d.due_date}T00:00:00`).toLocaleDateString(
                      "en-US",
                    )}
                    {d.completed_at
                      ? `, done ${new Date(d.completed_at).toLocaleDateString("en-US")}`
                      : ""}
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </div>
      </div>
    </>
  );
}
