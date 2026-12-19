import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { formatMoney, toNumber } from "@/lib/format";
import PrintButton from "@/components/PrintButton";
import type { Payment } from "@/lib/types";

// A printable receipt for one of the owner's own payments. RLS does the
// guarding: the payments policies only let an owner read payments for
// units they own, so a receipt that isn't theirs simply doesn't exist
// as far as this query is concerned.
export default async function ReceiptPage({
  params,
}: {
  params: Promise<{ associationId: string; paymentId: string }>;
}) {
  const { associationId, paymentId } = await params;
  const supabase = await createClient();

  const { data: paymentData } = await supabase
    .from("payments")
    .select(
      "id, association_id, unit_id, owner_id, charge_id, method, status, amount, processing_fee, check_number, failure_reason, received_at, created_at",
    )
    .eq("id", paymentId)
    .eq("association_id", associationId)
    .maybeSingle();
  const payment = paymentData as unknown as Payment | null;
  if (!payment) notFound();

  const { data: association } = await supabase
    .from("associations")
    .select("legal_name, display_name")
    .eq("id", associationId)
    .maybeSingle();

  const { data: unit } = await supabase
    .from("units")
    .select("unit_label, building")
    .eq("id", payment.unit_id)
    .maybeSingle();

  const { data: allocationsData } = await supabase
    .from("payment_allocations")
    .select("charge_id, amount, charges(period, due_date)")
    .eq("payment_id", payment.id);
  const allocations = (allocationsData ?? []) as unknown as {
    charge_id: string;
    amount: number | string;
    charges: { period: string; due_date: string } | null;
  }[];

  const methodLabel =
    payment.method === "ach"
      ? "Bank transfer (ACH)"
      : payment.method === "check"
        ? `Paper check${payment.check_number ? ` #${payment.check_number}` : ""}`
        : payment.method === "card"
          ? "Card"
          : payment.method;

  return (
    <>
      <p className="small muted no-print">
        <Link href={`/a/${associationId}/portal`}>← Back to my portal</Link>
      </p>
      <div className="card">
        <h2 style={{ marginTop: 0 }}>Payment receipt</h2>
        <p className="muted" style={{ marginTop: 0 }}>
          {association?.legal_name ?? association?.display_name ?? ""}
        </p>
        <table>
          <tbody>
            <tr>
              <td>Unit</td>
              <td>
                <strong>{unit?.unit_label ?? ""}</strong>
                {unit?.building ? ` · ${unit.building}` : ""}
              </td>
            </tr>
            <tr>
              <td>Date</td>
              <td>
                {new Date(
                  payment.received_at ?? payment.created_at,
                ).toLocaleDateString("en-US")}
              </td>
            </tr>
            <tr>
              <td>Method</td>
              <td>{methodLabel}</td>
            </tr>
            <tr>
              <td>Status</td>
              <td>{payment.status}</td>
            </tr>
            <tr>
              <td>Amount paid</td>
              <td>
                <strong>{formatMoney(payment.amount)}</strong>
              </td>
            </tr>
            <tr>
              <td>Processing fee (at cost)</td>
              <td>{formatMoney(payment.processing_fee)}</td>
            </tr>
            <tr>
              <td>Applied to dues</td>
              <td>
                {formatMoney(
                  toNumber(payment.amount) - toNumber(payment.processing_fee),
                )}
              </td>
            </tr>
          </tbody>
        </table>

        {allocations.length > 0 ? (
          <>
            <h3>Applied to</h3>
            <table>
              <thead>
                <tr>
                  <th>Period</th>
                  <th>Due date</th>
                  <th>Amount</th>
                </tr>
              </thead>
              <tbody>
                {allocations.map((a) => (
                  <tr key={a.charge_id}>
                    <td>{a.charges?.period ?? ""}</td>
                    <td>{a.charges?.due_date ?? ""}</td>
                    <td>{formatMoney(a.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : null}

        <p className="small muted">
          Receipt generated from the association&rsquo;s ledger. Questions?
          Contact your board — DuesLedger never holds your money; payments
          go directly to the association&rsquo;s own account.
        </p>
        <div className="btn-row no-print">
          <PrintButton />
        </div>
      </div>
    </>
  );
}
