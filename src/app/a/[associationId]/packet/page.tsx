import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { formatMoney, toNumber } from "@/lib/format";
import type { TreasurerPacket } from "@/lib/types";
import { generatePacket } from "./actions";

export default async function PacketPage({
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
  const { data: packetsData } = await supabase
    .from("treasurer_packets")
    .select("id, association_id, kind, period_from, period_to, snapshot, created_at")
    .eq("association_id", associationId)
    .order("created_at", { ascending: false })
    .limit(25);
  const packets = (packetsData ?? []) as unknown as TreasurerPacket[];

  const generateBound = generatePacket.bind(null, associationId);

  return (
    <>
      <h1>Treasurer packet</h1>
      <p className="muted">
        One document with the whole picture — fund balances, the ledger
        summary, who owes what, the roster, and the reserve position —
        assembled from the live books the moment you generate it, then
        frozen. Hand it to an auditor, a bank, or the next treasurer.
      </p>
      {error ? <div className="notice error">{error}</div> : null}
      {notice ? <div className="notice info">{notice}</div> : null}

      <div className="card">
        <h2>Generate a packet</h2>
        <form action={generateBound}>
          <label>
            Kind
            <select name="kind" defaultValue="treasurer_packet">
              <option value="treasurer_packet">
                Treasurer packet — the books, for an auditor or the bank
              </option>
              <option value="handover_packet">
                Handover packet — everything above, plus the board roster,
                account status, and a handover checklist
              </option>
            </select>
          </label>
          <label>
            Period from (optional)
            <input type="date" name="period_from" />
          </label>
          <label>
            Period to (optional)
            <input type="date" name="period_to" />
          </label>
          <div className="btn-row">
            <button className="btn" type="submit">
              Generate packet
            </button>
          </div>
        </form>
        <p className="muted small">
          Balances in the packet are always all-time, straight from the
          ledger. The period only scopes the ledger summary, the
          billed-vs-collected section, and the transfers list.
        </p>
      </div>

      <div className="card">
        <h2>Past packets</h2>
        {packets.length === 0 ? (
          <p className="muted">No packets generated yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Generated</th>
                <th>Kind</th>
                <th>Period</th>
                <th>Operating</th>
                <th>Reserve</th>
                <th>% funded</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {packets.map((p) => (
                <tr key={p.id}>
                  <td>
                    {new Date(p.created_at).toLocaleString("en-US", {
                      timeZoneName: "short",
                    })}
                  </td>
                  <td>{p.kind.replace("_", " ")}</td>
                  <td>
                    {p.period_from ?? "…"} → {p.period_to ?? "…"}
                  </td>
                  <td>{formatMoney(p.snapshot.fund_totals.operating)}</td>
                  <td>{formatMoney(p.snapshot.fund_totals.reserve)}</td>
                  <td>
                    {p.snapshot.reserve.percent_funded !== null
                      ? `${toNumber(p.snapshot.reserve.percent_funded)}%`
                      : "—"}
                  </td>
                  <td>
                    <Link href={`/a/${associationId}/packet/${p.id}`}>
                      Open
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
