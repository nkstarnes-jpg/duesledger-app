import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { formatMoney, toNumber } from "@/lib/format";
import type { TreasurerPacket } from "@/lib/types";
import PrintButton from "@/components/PrintButton";

const ENTRY_LABELS: Record<string, string> = {
  charge: "Charges",
  payment: "Payments",
  late_fee: "Late fees",
  expense: "Expenses",
  opening_balance: "Opening balances",
  adjustment: "Adjustments",
  reversal: "Reversals",
  transfer: "Transfers between funds",
};

function LedgerSummaryTable({
  title,
  summary,
}: {
  title: string;
  summary: Record<string, number>;
}) {
  const keys = Object.keys(summary).sort();
  if (keys.length === 0) return null;
  return (
    <>
      <h3>{title}</h3>
      <table>
        <tbody>
          {keys.map((k) => (
            <tr key={k}>
              <td>{ENTRY_LABELS[k] ?? k}</td>
              <td>{formatMoney(summary[k])}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export default async function PacketDetailPage({
  params,
}: {
  params: Promise<{ associationId: string; packetId: string }>;
}) {
  const { associationId, packetId } = await params;

  const board = await getBoardMembership(associationId);
  if (!board) notFound();

  const supabase = await createClient();
  const { data } = await supabase
    .from("treasurer_packets")
    .select("id, association_id, kind, period_from, period_to, snapshot, created_at")
    .eq("id", packetId)
    .eq("association_id", associationId)
    .maybeSingle();
  const packet = data as unknown as TreasurerPacket | null;
  if (!packet) notFound();

  const s = packet.snapshot;
  const a = s.association;

  return (
    <>
      <p className="small muted no-print">
        <Link href={`/a/${associationId}/packet`}>← All packets</Link>
      </p>
      <div className="btn-row no-print" style={{ marginTop: 0 }}>
        <PrintButton />
      </div>

      <h1 style={{ marginBottom: "0.25rem" }}>
        {a.display_name} —{" "}
        {packet.kind === "handover_packet"
          ? "Treasurer handover packet"
          : "Treasurer packet"}
      </h1>
      <p className="muted" style={{ marginTop: 0 }}>
        {a.legal_name}
        {a.address_line ? ` · ${a.address_line}` : ""}
        {a.city ? `, ${a.city}` : ""}
        {a.state ? `, ${a.state}` : ""} {a.zip ?? ""} · {a.unit_count} unit
        {a.unit_count === 1 ? "" : "s"}
        <br />
        Generated{" "}
        {new Date(s.generated_at).toLocaleString("en-US", {
          timeZoneName: "short",
        })}{" "}
        · period{" "}
        {s.period.from ?? "beginning"} → {s.period.to ?? "generation date"} ·
        balances are all-time, from the ledger
      </p>

      <div className="card">
        <h2>Fund balances</h2>
        <table>
          <thead>
            <tr>
              <th>Fund</th>
              <th>Type</th>
              <th>Balance</th>
            </tr>
          </thead>
          <tbody>
            {s.fund_balances.map((f) => (
              <tr key={f.fund_id}>
                <td>{f.name}</td>
                <td>{f.fund_type}</td>
                <td>{formatMoney(f.balance)}</td>
              </tr>
            ))}
            <tr>
              <td>
                <strong>Operating total</strong>
              </td>
              <td></td>
              <td>
                <strong>{formatMoney(s.fund_totals.operating)}</strong>
              </td>
            </tr>
            <tr>
              <td>
                <strong>Reserve total</strong>
              </td>
              <td></td>
              <td>
                <strong>{formatMoney(s.fund_totals.reserve)}</strong>
              </td>
            </tr>
            <tr>
              <td>
                <strong>All funds</strong>
              </td>
              <td></td>
              <td>
                <strong>{formatMoney(s.fund_totals.all)}</strong>
              </td>
            </tr>
          </tbody>
        </table>
        <p className="muted small">
          Every balance is the sum of that fund&rsquo;s ledger entries.
          The ledger is immutable — corrections are new entries, never
          edits — so these numbers can be re-derived at any time.
        </p>
      </div>

      <div className="card">
        <h2>Ledger summary</h2>
        <LedgerSummaryTable title="This period" summary={s.ledger_summary.period} />
        <LedgerSummaryTable title="All time" summary={s.ledger_summary.all_time} />
      </div>

      <div className="card">
        <h2>Billed vs. collected</h2>
        <table>
          <tbody>
            <tr>
              <td>Charges billed ({s.budget_vs_actual.charges_count})</td>
              <td>{formatMoney(s.budget_vs_actual.billed)}</td>
            </tr>
            <tr>
              <td>— to operating</td>
              <td>{formatMoney(s.budget_vs_actual.billed_operating)}</td>
            </tr>
            <tr>
              <td>— to reserve</td>
              <td>{formatMoney(s.budget_vs_actual.billed_reserve)}</td>
            </tr>
            <tr>
              <td>Collected against those charges</td>
              <td>{formatMoney(s.budget_vs_actual.collected)}</td>
            </tr>
            <tr>
              <td>Collection rate</td>
              <td>
                {s.budget_vs_actual.collection_rate !== null
                  ? `${toNumber(s.budget_vs_actual.collection_rate)}%`
                  : "—"}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className="card">
        <h2>Delinquency</h2>
        <p>
          Total outstanding:{" "}
          <strong>{formatMoney(s.delinquency.total_outstanding)}</strong>{" "}
          across {s.delinquency.units.length} unit(s).
        </p>
        {s.delinquency.units.length > 0 ? (
          <table>
            <thead>
              <tr>
                <th>Unit</th>
                <th>Owner</th>
                <th>Current</th>
                <th>1–30</th>
                <th>31–60</th>
                <th>61–90</th>
                <th>90+</th>
                <th>Total owed</th>
                <th>Oldest due</th>
              </tr>
            </thead>
            <tbody>
              {s.delinquency.units.map((u) => (
                <tr key={u.unit_label}>
                  <td>{u.unit_label}</td>
                  <td>{u.owner_name ?? "—"}</td>
                  <td>{formatMoney(u.current)}</td>
                  <td>{formatMoney(u.days_1_30)}</td>
                  <td>{formatMoney(u.days_31_60)}</td>
                  <td>{formatMoney(u.days_61_90)}</td>
                  <td>{formatMoney(u.days_over_90)}</td>
                  <td>{formatMoney(u.total_outstanding)}</td>
                  <td>{u.oldest_due_date ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </div>

      <div className="card">
        <h2>Reserve status</h2>
        {s.reserve.study ? (
          <p className="muted">
            {s.reserve.study.study_type.replace("_", " ")} study,{" "}
            {s.reserve.study.study_date}
            {s.reserve.study.prepared_by
              ? ` · prepared by ${s.reserve.study.prepared_by}`
              : ""}
            {s.reserve.study.next_due_date
              ? ` · next due ${s.reserve.study.next_due_date}`
              : ""}
          </p>
        ) : (
          <p className="muted">No reserve study on record.</p>
        )}
        <table>
          <tbody>
            <tr>
              <td>Reserve balance (ledger)</td>
              <td>{formatMoney(s.reserve.reserve_balance)}</td>
            </tr>
            <tr>
              <td>Required by the study</td>
              <td>{formatMoney(s.reserve.required_total)}</td>
            </tr>
            <tr>
              <td>Percent funded</td>
              <td>
                {s.reserve.percent_funded !== null
                  ? `${toNumber(s.reserve.percent_funded)}%`
                  : "—"}
              </td>
            </tr>
            <tr>
              <td>Shortfall</td>
              <td>{formatMoney(s.reserve.shortfall)}</td>
            </tr>
          </tbody>
        </table>
        {s.reserve.underfunded ? (
          <div className="notice warn" style={{ marginTop: "1rem" }}>
            The reserve is below the balance the study requires. That is
            the board&rsquo;s funding decision to make — this packet only
            reports it.
          </div>
        ) : null}
        {s.reserve.components.length > 0 ? (
          <table>
            <thead>
              <tr>
                <th>Component</th>
                <th>Useful life</th>
                <th>Remaining</th>
                <th>Replacement cost</th>
                <th>Required balance</th>
              </tr>
            </thead>
            <tbody>
              {s.reserve.components.map((c) => (
                <tr key={c.name}>
                  <td>{c.name}</td>
                  <td>
                    {c.useful_life_years !== null
                      ? `${toNumber(c.useful_life_years)} yrs`
                      : "—"}
                  </td>
                  <td>
                    {c.remaining_life_years !== null
                      ? `${toNumber(c.remaining_life_years)} yrs`
                      : "—"}
                  </td>
                  <td>{formatMoney(c.replacement_cost)}</td>
                  <td>{formatMoney(c.required_balance)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </div>

      {s.transfers_out_of_reserve.length > 0 ? (
        <div className="card">
          <h2>Transfers out of reserve (this period)</h2>
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>From</th>
                <th>To</th>
                <th>Amount</th>
                <th>Memo</th>
              </tr>
            </thead>
            <tbody>
              {s.transfers_out_of_reserve.map((t) => (
                <tr key={t.transfer_id}>
                  <td>{t.created_at.slice(0, 10)}</td>
                  <td>{t.from_fund}</td>
                  <td>{t.to_fund}</td>
                  <td>{formatMoney(t.amount)}</td>
                  <td>{t.memo}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      <div className="card">
        <h2>Bank &amp; reconciliation state</h2>
        {s.bank.unmatched_lines.length > 0 ? (
          <>
            <p>
              <span className="badge warn">
                {s.bank.unmatched_lines.length} unexplained bank line(s)
              </span>
            </p>
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Description</th>
                  <th>Amount</th>
                </tr>
              </thead>
              <tbody>
                {s.bank.unmatched_lines.map((l) => (
                  <tr key={l.line_id}>
                    <td>{l.posted_date}</td>
                    <td>{l.description}</td>
                    <td>{formatMoney(l.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : (
          <p>
            <span className="badge ok">No unexplained bank lines</span>
          </p>
        )}
        <table>
          <tbody>
            <tr>
              <td>Latest bank reconciliation</td>
              <td>
                {s.bank.latest_bank_run
                  ? `${s.bank.latest_bank_run.status} · ${s.bank.latest_bank_run.created_at.slice(0, 10)} · ${s.bank.latest_bank_run.lines_unmatched} unexplained`
                  : "never run"}
              </td>
            </tr>
            <tr>
              <td>Latest Stripe-vs-ledger reconciliation</td>
              <td>
                {s.bank.latest_stripe_reconciliation
                  ? `${s.bank.latest_stripe_reconciliation.status} · difference ${formatMoney(s.bank.latest_stripe_reconciliation.difference)}`
                  : "never run"}
              </td>
            </tr>
            <tr>
              <td>Latest balance verification</td>
              <td>
                {s.bank.latest_balance_verification
                  ? `${s.bank.latest_balance_verification.status} · ${s.bank.latest_balance_verification.funds_mismatched} fund(s) mismatched`
                  : "never run"}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className="card">
        <h2>Roster</h2>
        <table>
          <thead>
            <tr>
              <th>Unit</th>
              <th>Owner</th>
              <th>Email</th>
              <th>Phone</th>
              <th>Mailing address</th>
              <th>Balance</th>
            </tr>
          </thead>
          <tbody>
            {s.roster.map((r) => (
              <tr key={r.unit_label}>
                <td>{r.unit_label}</td>
                <td>{r.owner_name ?? "—"}</td>
                <td>{r.email ?? "—"}</td>
                <td>{r.phone ?? "—"}</td>
                <td>{r.mailing_address ?? "—"}</td>
                <td>{formatMoney(r.balance)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {s.handover ? (
        <div className="card">
          <h2>Handover</h2>
          <h3>Board</h3>
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Email</th>
                <th>Role</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {s.handover.board.map((m, i) => (
                <tr key={`${m.email ?? ""}-${i}`}>
                  <td>{m.name ?? "—"}</td>
                  <td>{m.email ?? "—"}</td>
                  <td>{m.role.replace("_", " ")}</td>
                  <td>{m.is_primary_contact ? "primary contact" : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <table>
            <tbody>
              <tr>
                <td>Stripe (owner payments)</td>
                <td>
                  {s.handover.stripe.connected
                    ? `connected · onboarding ${s.handover.stripe.onboarding_status} · cards ${s.handover.stripe.cards_enabled ? "on" : "off"}`
                    : "not connected"}
                </td>
              </tr>
              <tr>
                <td>DuesLedger subscription</td>
                <td>{s.handover.subscription_status}</td>
              </tr>
              <tr>
                <td>Active autopay enrollments</td>
                <td>{s.handover.active_autopay_enrollments}</td>
              </tr>
              <tr>
                <td>Documents on file</td>
                <td>{s.handover.documents_on_file}</td>
              </tr>
            </tbody>
          </table>
          <h3>Handover checklist</h3>
          <ul>
            {s.handover.checklist.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <p className="muted small">
        Generated by DuesLedger from the association&rsquo;s ledger. This
        packet is a financial report, not legal or accounting advice;
        the board remains responsible for its own filings and deadlines.
      </p>
    </>
  );
}
