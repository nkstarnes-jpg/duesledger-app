import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { formatMoney } from "@/lib/format";
import type { ResalePacket, Unit } from "@/lib/types";
import {
  deliverPacket,
  expirePacket,
  generatePacket,
  requestPacket,
} from "./actions";

// Business days remaining between two dates, mirroring the SQL
// add_business_days clock that stamped the due date: count Mon–Fri
// days after `from`, up to and including `to`.
function businessDaysBetween(from: Date, to: Date): number {
  const a = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  const b = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate()));
  if (b <= a) return 0;
  let count = 0;
  const cursor = new Date(a);
  while (cursor < b) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const dow = cursor.getUTCDay();
    if (dow >= 1 && dow <= 5) count++;
  }
  return count;
}

const STATUS_BADGE: Record<string, string> = {
  requested: "warn",
  generated: "",
  delivered: "ok",
  expired: "error",
};

export default async function ResalePage({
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

  const { data: unitsData } = await supabase
    .from("units")
    .select("id, association_id, unit_label, building, dues_amount_override, created_at")
    .eq("association_id", associationId)
    .order("unit_label", { ascending: true });
  const units = (unitsData ?? []) as unknown as Unit[];
  const unitById = new Map(units.map((u) => [u.id, u]));

  const { data: packetsData } = await supabase
    .from("resale_packets")
    .select(
      "id, association_id, unit_id, requested_by, requested_by_contact, requested_at, due_at, status, document_id, delivered_to, delivered_at, created_by_user_id, created_at",
    )
    .eq("association_id", associationId)
    .order("requested_at", { ascending: false })
    .limit(50);
  const packets = (packetsData ?? []) as unknown as ResalePacket[];

  const requestBound = requestPacket.bind(null, associationId);
  const generateBound = generatePacket.bind(null, associationId);
  const deliverBound = deliverPacket.bind(null, associationId);
  const expireBound = expirePacket.bind(null, associationId);

  const now = new Date();

  return (
    <>
      <h1>Resale packets</h1>
      <p className="muted">
        When a unit sells, the buyer&rsquo;s side asks the association
        for the estoppel packet: what the unit owes, what the dues are,
        what&rsquo;s pending. Florida gives the association{" "}
        <strong>10 business days</strong> from the request — the clock
        below is that clock. Generating a packet freezes its numbers
        from the live books at that moment; a frozen packet is never
        edited, so what was sent can always be shown again exactly as
        sent.
      </p>
      {sp.error ? <div className="notice error">{sp.error}</div> : null}
      {sp.notice ? <div className="notice info">{sp.notice}</div> : null}

      <div className="card">
        <h2 style={{ marginTop: 0 }}>New request</h2>
        <form action={requestBound}>
          <div className="btn-row">
            <label>
              Unit{" "}
              <select name="unit_id" required defaultValue="">
                <option value="" disabled>
                  Pick a unit
                </option>
                {units.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.unit_label}
                    {u.building ? ` · ${u.building}` : ""}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Requested by{" "}
              <input
                type="text"
                name="requested_by"
                required
                placeholder="Seller, realtor, or title company"
              />
            </label>
            <label>
              Their contact{" "}
              <input
                type="text"
                name="requested_by_contact"
                placeholder="Email or phone (optional)"
              />
            </label>
            <button className="btn" type="submit">
              Start the clock
            </button>
          </div>
        </form>
      </div>

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Packet queue</h2>
        {packets.length === 0 ? (
          <p className="muted">No packet requests yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Unit</th>
                <th>Requested by</th>
                <th>Due</th>
                <th>Clock</th>
                <th>Status</th>
                <th>Amount due</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {packets.map((p) => {
                const open = p.status === "requested" || p.status === "generated";
                const daysLeft = open
                  ? businessDaysBetween(now, new Date(p.due_at))
                  : null;
                const overdue =
                  open && new Date(p.due_at).getTime() < now.getTime();
                return (
                  <tr key={p.id}>
                    <td>{unitById.get(p.unit_id)?.unit_label ?? ""}</td>
                    <td className="small">
                      {p.requested_by}
                      {p.requested_by_contact ? (
                        <span className="muted"> · {p.requested_by_contact}</span>
                      ) : null}
                    </td>
                    <td className="small">
                      {new Date(p.due_at).toLocaleDateString("en-US")}
                    </td>
                    <td className="small">
                      {daysLeft === null
                        ? "—"
                        : overdue
                          ? "past due"
                          : `${daysLeft} business day${daysLeft === 1 ? "" : "s"} left`}
                    </td>
                    <td>
                      <span className={"badge " + (STATUS_BADGE[p.status] ?? "")}>
                        {p.status}
                      </span>
                    </td>
                    <td>
                      {p.snapshot
                        ? formatMoney(Number(p.snapshot.balance.amount_due))
                        : "—"}
                    </td>
                    <td>
                      <span className="btn-row">
                        {p.status === "requested" ? (
                          <form action={generateBound}>
                            <input type="hidden" name="packet_id" value={p.id} />
                            <button className="btn secondary" type="submit">
                              Generate
                            </button>
                          </form>
                        ) : null}
                        {p.snapshot ? (
                          <Link
                            className="btn secondary"
                            href={`/a/${associationId}/resale/${p.id}`}
                          >
                            View
                          </Link>
                        ) : null}
                        {p.status === "generated" ? (
                          <form action={deliverBound}>
                            <input type="hidden" name="packet_id" value={p.id} />
                            <input
                              type="text"
                              name="delivered_to"
                              required
                              placeholder="Delivered to"
                              style={{ width: "9rem" }}
                            />{" "}
                            <button className="btn secondary" type="submit">
                              Mark delivered
                            </button>
                          </form>
                        ) : null}
                        {open ? (
                          <form action={expireBound}>
                            <input type="hidden" name="packet_id" value={p.id} />
                            <button className="btn secondary" type="submit">
                              Expire
                            </button>
                          </form>
                        ) : null}
                      </span>
                      {p.status === "delivered" ? (
                        <span className="small muted">
                          to {p.delivered_to} ·{" "}
                          {p.delivered_at
                            ? new Date(p.delivered_at).toLocaleDateString("en-US")
                            : ""}
                        </span>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
