import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getMembership } from "@/lib/associations";
import { isBoardRole } from "@/lib/types";
import type { Association } from "@/lib/types";
import AddToHomeScreenLink from "@/components/AddToHomeScreenLink";

export default async function AssociationLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ associationId: string }>;
}) {
  const { associationId } = await params;

  const membership = await getMembership(associationId);
  if (!membership) notFound();

  const supabase = await createClient();
  const { data: association } = await supabase
    .from("associations")
    .select(
      "id, legal_name, display_name, association_type, city, state, unit_count, fiscal_year_start_month, subscription_status, created_at",
    )
    .eq("id", associationId)
    .maybeSingle<Association>();

  if (!association) notFound();

  const board = isBoardRole(membership.role);

  return (
    <>
      <p className="small muted no-print" style={{ marginBottom: "0.25rem" }}>
        <Link href="/">← My associations</Link>
      </p>
      <h1 className="no-print" style={{ marginTop: 0, marginBottom: "0.25rem" }}>
        {association.display_name}
      </h1>
      <p className="muted no-print" style={{ marginTop: 0 }}>
        {association.city ? `${association.city}, ` : ""}
        {association.state ?? ""} · {association.unit_count} unit
        {association.unit_count === 1 ? "" : "s"} · your role:{" "}
        {membership.role.replace("_", " ")}
      </p>
      <div className="btn-row no-print" style={{ marginTop: "0.5rem", marginBottom: "1.5rem" }}>
        {board ? (
          <>
            <Link className="btn secondary" href={`/a/${associationId}`}>
              Home
            </Link>
            <Link className="btn secondary" href={`/a/${associationId}/roster`}>
              People
            </Link>
            <Link className="btn secondary" href={`/a/${associationId}/dues`}>
              Dues
            </Link>
            <Link className="btn secondary" href={`/a/${associationId}/expenses`}>
              Money out
            </Link>
            <Link className="btn secondary" href={`/a/${associationId}/documents`}>
              Papers
            </Link>
            <Link className="btn secondary" href={`/a/${associationId}/more`}>
              More
            </Link>
          </>
        ) : (
          <Link className="btn secondary" href={`/a/${associationId}/pay`}>
            Pay dues
          </Link>
        )}
      </div>
      {children}
      <p className="small muted no-print" style={{ marginTop: "2rem" }}>
        Need help? Email{" "}
        <a href="mailto:support@duesledger.com">support@duesledger.com</a>{" "}
        — a person answers.
      </p>
      {/* The quiet way back to the install offer: stays after the big
          card is dismissed, hides only when already installed. */}
      <AddToHomeScreenLink />
    </>
  );
}
