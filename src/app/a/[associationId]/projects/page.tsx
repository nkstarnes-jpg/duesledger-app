import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import type { Project, ProjectStatus } from "@/lib/types";
import { createProject, deleteProject, updateProject } from "./actions";

const STATUS_LABELS: Record<ProjectStatus, string> = {
  planned: "Planned",
  scheduled: "Scheduled",
  in_progress: "In progress",
  on_hold: "On hold",
  completed: "Completed",
};

const STATUS_BADGE: Record<ProjectStatus, string> = {
  planned: "",
  scheduled: "",
  in_progress: "warn",
  on_hold: "error",
  completed: "ok",
};

export default async function ProjectsPage({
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

  const supabase = await createClient();
  const { data } = await supabase
    .from("projects")
    .select(
      "id, association_id, title, status, scheduled_date, note, created_by_user_id, created_at, updated_at",
    )
    .eq("association_id", associationId)
    .order("created_at", { ascending: false });
  const projects = (data ?? []) as unknown as Project[];
  const active = projects.filter((p) => p.status !== "completed");
  const completed = projects.filter((p) => p.status === "completed");

  const createBound = createProject.bind(null, associationId);
  const updateBound = updateProject.bind(null, associationId);
  const deleteBound = deleteProject.bind(null, associationId);

  function renderRow(p: Project) {
    return (
      <tr key={p.id}>
        <td>
          <strong>{p.title}</strong>
          {p.note ? <div className="small muted">{p.note}</div> : null}
        </td>
        <td>
          <span className={"badge " + STATUS_BADGE[p.status]}>
            {STATUS_LABELS[p.status]}
          </span>
        </td>
        <td className="small">
          {p.scheduled_date
            ? new Date(`${p.scheduled_date}T00:00:00`).toLocaleDateString(
                "en-US",
              )
            : "—"}
        </td>
        <td>
          <form action={updateBound} className="btn-row">
            <input type="hidden" name="project_id" value={p.id} />
            <select name="status" defaultValue={p.status}>
              {Object.entries(STATUS_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <input
              type="date"
              name="scheduled_date"
              defaultValue={p.scheduled_date ?? ""}
            />
            <input
              type="text"
              name="note"
              defaultValue={p.note}
              placeholder="Note"
              style={{ width: "10rem" }}
            />
            <button className="btn secondary" type="submit">
              Update
            </button>
          </form>
          <form action={deleteBound} style={{ marginTop: "0.25rem" }}>
            <input type="hidden" name="project_id" value={p.id} />
            <button className="btn secondary" type="submit">
              Remove
            </button>
          </form>
        </td>
      </tr>
    );
  }

  return (
    <>
      <h1>Projects &amp; repairs</h1>
      <p className="muted">
        The simple status list owners see in their portal: what&rsquo;s
        being done, where it stands, and when. Owners stop texting the
        board when the answer is already posted. Keep it to the big
        work — this is a status board, not a ticket system.
      </p>
      {sp.error ? <div className="notice error">{sp.error}</div> : null}
      {sp.notice ? <div className="notice info">{sp.notice}</div> : null}

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Add a project</h2>
        <form action={createBound}>
          <div className="btn-row">
            <label>
              Title{" "}
              <input
                type="text"
                name="title"
                required
                placeholder="Pool resurfacing"
              />
            </label>
            <label>
              Status{" "}
              <select name="status" defaultValue="planned">
                {Object.entries(STATUS_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Date{" "}
              <input type="date" name="scheduled_date" />
            </label>
            <label>
              Note{" "}
              <input
                type="text"
                name="note"
                placeholder="Optional — one line"
              />
            </label>
            <button className="btn" type="submit">
              Add project
            </button>
          </div>
        </form>
      </div>

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Current work</h2>
        {active.length === 0 ? (
          <p className="muted">Nothing on the board right now.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Project</th>
                <th>Status</th>
                <th>Date</th>
                <th></th>
              </tr>
            </thead>
            <tbody>{active.map(renderRow)}</tbody>
          </table>
        )}
        {completed.length > 0 ? (
          <>
            <h3>Completed</h3>
            <table>
              <tbody>{completed.map(renderRow)}</tbody>
            </table>
          </>
        ) : null}
      </div>
    </>
  );
}
