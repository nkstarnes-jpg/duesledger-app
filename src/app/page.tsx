import Link from "next/link";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import type { Association } from "@/lib/types";

export default async function HomePage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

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

  return (
    <>
      <h1>My associations</h1>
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
                    {a.state ?? ""} · {a.unit_count} units · your role:{" "}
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
