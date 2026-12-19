import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { formatMoney } from "@/lib/format";
import type { ResalePacket } from "@/lib/types";

// The frozen packet, exactly as generated. This page reads the
// snapshot on the packet row — never the live books — so re-opening
// it months later shows what was actually sent. Print it for the
// paper copy (the app's standing print pattern).
export default async function ResalePacketPage({
  params,
}: {
  params: Promise<{ associationId: string; packetId: string }>;
}) {
  const { associationId, packetId } = await params;

  const board = await getBoardMembership(associationId);
  if (!board) notFound();

  const supabase = await createClient();
  const { data } = await supabase
    .from("resale_packets")
    .select(
      "id, association_id, unit_id, requested_by, requested_by_contact, requested_at, due_at, status, snapshot, document_id, delivered_to, delivered_at, created_at",
    )
    .eq("association_id", associationId)
    .eq("id", packetId)
    .maybeSingle();
  const packet = data as unknown as ResalePacket | null;
  if (!packet || !packet.snapshot) notFound();
  const snap = packet.snapshot;

  return (
    <>
      <p className="small muted no-print">
        <Link href={`/a/${associationId}/resale`}>← Resale packets</Link>
      </p>
      <h1 style={{ marginTop: 0 }}>
        Resale packet — {snap.unit.unit_label}
      </h1>
      <p className="muted">
        {snap.association.legal_name} · Requested by {snap.packet.requested_by}{" "}
        on {new Date(snap.packet.requested_at).toLocaleDateString("en-US")} ·
        generated{" "}
        {new Date(snap.packet.generated_at).toLocaleDateString("en-US")} ·
        statutory due date{" "}
        {new Date(snap.packet.due_at).toLocaleDateString("en-US")} (
        {snap.packet.turnaround}). Status: {packet.status}
        {packet.delivered_to
          ? ` · delivered to ${packet.delivered_to}${
              packet.delivered_at
                ? ` on ${new Date(packet.delivered_at).toLocaleDateString("en-US")}`
                : ""
            }`
          : ""}
        .
      </p>

      <div className="card">
        <h2 style={{ marginTop: 0 }}>The unit</h2>
        <p>
          <strong>{snap.unit.unit_label}</strong>
          {snap.unit.building ? ` · ${snap.unit.building}` : ""} —{" "}
          {snap.association.display_name},{" "}
          {[snap.association.address_line, snap.association.city,
            snap.association.state, snap.association.zip]
            .filter(Boolean)
            .join(", ")}
        </p>
        {snap.owner ? (
          <p className="muted">
            Owner of record at generation: {snap.owner.display_name}
            {snap.owner.mailing_address
              ? ` · ${snap.owner.mailing_address}`
              : ""}{" "}
            (since{" "}
            {new Date(
              `${snap.owner.ownership_start}T00:00:00`,
            ).toLocaleDateString("en-US")}
            ).
          </p>
        ) : (
          <p className="muted">No current owner of record at generation.</p>
        )}
      </div>

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Balance</h2>
        <p style={{ fontSize: "1.25rem" }}>
          {formatMoney(Number(snap.balance.amount_due))} due
        </p>
        <p className="muted small">
          The unit&rsquo;s ledger balance as of{" "}
          {new Date(snap.balance.as_of).toLocaleString("en-US", {
            timeZoneName: "short",
          })}, frozen
          when this packet was generated.
        </p>
        <h3>Open charges</h3>
        {snap.open_charges.length === 0 ? (
          <p className="muted">No open charges.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Period</th>
                <th>Amount</th>
                <th>Due</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {snap.open_charges.map((c, i) => (
                <tr key={i}>
                  <td>{c.period}</td>
                  <td>{formatMoney(Number(c.amount))}</td>
                  <td className="small">
                    {new Date(`${c.due_date}T00:00:00`).toLocaleDateString(
                      "en-US",
                    )}
                  </td>
                  <td>{c.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Dues the buyer will owe</h2>
        {snap.dues.length === 0 ? (
          <p className="muted">No active dues schedule at generation.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Schedule</th>
                <th>Per unit</th>
                <th>Cadence</th>
                <th>Operating</th>
                <th>Reserve</th>
              </tr>
            </thead>
            <tbody>
              {snap.dues.map((d, i) => (
                <tr key={i}>
                  <td>
                    {d.name}
                    {d.special_assessment ? " (special assessment)" : ""}
                  </td>
                  <td>{formatMoney(Number(d.amount_per_unit))}</td>
                  <td>{d.cadence}</td>
                  <td>{formatMoney(Number(d.operating_portion))}</td>
                  <td>{formatMoney(Number(d.reserve_portion))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <h3>Association funds at generation</h3>
        <ul>
          {snap.funds.map((f, i) => (
            <li key={i}>
              {f.name}: {formatMoney(Number(f.balance))}
            </li>
          ))}
        </ul>
        {snap.pending_items.length > 0 ? (
          <>
            <h3>Pending items</h3>
            <ul>
              {snap.pending_items.map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
          </>
        ) : null}
      </div>

      <p className="small muted">
        This packet is a frozen snapshot of the association&rsquo;s
        books at generation time. It is a records document prepared
        from the association&rsquo;s own ledger — not legal advice.
      </p>
    </>
  );
}
