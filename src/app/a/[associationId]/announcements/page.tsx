import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import type { Announcement } from "@/lib/types";
import { createAnnouncement, deleteAnnouncement } from "./actions";

export default async function AnnouncementsPage({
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
    .from("announcements")
    .select(
      "id, association_id, title, body, published_at, created_by_user_id, created_at, updated_at",
    )
    .eq("association_id", associationId)
    .order("published_at", { ascending: false })
    .limit(50);
  const announcements = (data ?? []) as unknown as Announcement[];

  const createBound = createAnnouncement.bind(null, associationId);
  const deleteBound = deleteAnnouncement.bind(null, associationId);

  return (
    <>
      <h1>Announcements</h1>
      <p className="muted">
        One-way notes to every owner — water shutoffs, gate codes,
        storm prep, meeting reminders. They appear at the top of the
        owner portal. There is no reply thread, on purpose: questions
        go to the board the usual way, not into a comment war.
      </p>
      {sp.error ? <div className="notice error">{sp.error}</div> : null}
      {sp.notice ? <div className="notice info">{sp.notice}</div> : null}

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Post an announcement</h2>
        <form action={createBound}>
          <p>
            <label>
              Title{" "}
              <input
                type="text"
                name="title"
                required
                placeholder="Water shutoff Tuesday"
                style={{ width: "100%" }}
              />
            </label>
          </p>
          <p>
            <label>
              Details{" "}
              <textarea
                name="body"
                rows={3}
                placeholder="Water will be off 9am–1pm while the valves are replaced."
                style={{ width: "100%" }}
              />
            </label>
          </p>
          <button className="btn" type="submit">
            Post to owners
          </button>
        </form>
      </div>

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Posted</h2>
        {announcements.length === 0 ? (
          <p className="muted">Nothing posted yet.</p>
        ) : (
          announcements.map((a) => (
            <div key={a.id} style={{ marginBottom: "1.25rem" }}>
              <h3 style={{ marginBottom: "0.25rem" }}>
                {a.title}{" "}
                <span className="small muted" style={{ fontWeight: 400 }}>
                  {new Date(a.published_at).toLocaleDateString("en-US")}
                </span>
              </h3>
              {a.body ? (
                <p style={{ marginTop: 0, whiteSpace: "pre-wrap" }}>{a.body}</p>
              ) : null}
              <form action={deleteBound}>
                <input type="hidden" name="announcement_id" value={a.id} />
                <button className="btn secondary" type="submit">
                  Remove
                </button>
              </form>
            </div>
          ))
        )}
      </div>
    </>
  );
}
