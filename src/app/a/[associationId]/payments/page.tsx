import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { formatMoney, toNumber } from "@/lib/format";
import { naturalUnitCompare } from "@/lib/units";
import { fixtureMode } from "@/lib/stripe/server";
import type {
  AssociationPayments,
  AutopayEnrollment,
  Charge,
  Payment,
  ReconciliationRun,
  Unit,
} from "@/lib/types";
import {
  openStripeDashboard,
  recordManualPayment,
  refreshConnectStatus,
  reverseManualPayment,
  runAutopay,
  runReconciliation,
  setCardsEnabled,
  startOnboarding,
} from "./actions";

function statusBadge(status: string) {
  const cls =
    status === "succeeded" || status === "matched" || status === "active"
      ? "ok"
      : status === "failed" ||
          status === "returned" ||
          status === "mismatch" ||
          status === "restricted"
        ? "error"
        : "warn";
  return <span className={`badge ${cls}`}>{status.replace("_", " ")}</span>;
}

export default async function PaymentsPage({
  params,
  searchParams,
}: {
  params: Promise<{ associationId: string }>;
  searchParams: Promise<{ error?: string; notice?: string; connect?: string }>;
}) {
  const { associationId } = await params;
  const { error, notice, connect } = await searchParams;

  const board = await getBoardMembership(associationId);
  if (!board) notFound();

  const supabase = await createClient();
  const fixture = fixtureMode();

  const { data: assocData } = await supabase
    .from("associations")
    .select(
      "id, legal_name, display_name, association_type, address_line, city, state, zip, unit_count, fiscal_year_start_month, subscription_status, created_at, stripe_connect_account_id, stripe_onboarding_status, cards_enabled",
    )
    .eq("id", associationId)
    .maybeSingle();
  const association = assocData as unknown as AssociationPayments | null;
  if (!association) notFound();

  const { data: unitsData } = await supabase
    .from("units")
    .select("id, unit_label")
    .eq("association_id", associationId);
  const units = (
    (unitsData ?? []) as Pick<Unit, "id" | "unit_label">[]
  ).sort((x, y) => naturalUnitCompare(x.unit_label, y.unit_label));
  const unitLabel = new Map(units.map((u) => [u.id, u.unit_label]));

  const { data: paymentsData } = await supabase
    .from("payments")
    .select(
      "id, association_id, unit_id, owner_id, charge_id, method, status, amount, processing_fee, fee_disclosed_at, stripe_payment_intent_id, stripe_connect_account_id, failure_code, failure_reason, check_number, received_at, created_at",
    )
    .eq("association_id", associationId)
    .order("created_at", { ascending: false })
    .limit(50);
  const payments = (paymentsData ?? []) as unknown as Payment[];

  // The treasurer's memo on a recorded payment lives in the books: the
  // posting RPC appends it to the payment's ledger entries, after the
  // standard "Payment received — … portion" lead-in. Pull it back out
  // here so Recent payments can show it in the Note column.
  const memoByPayment = new Map<string, string>();
  if (payments.length > 0) {
    const { data: memoData } = await supabase
      .from("ledger_entries")
      .select("source_id, memo")
      .eq("association_id", associationId)
      .eq("source_type", "payment")
      .eq("entry_type", "payment")
      .in(
        "source_id",
        payments.map((p) => p.id),
      );
    for (const row of (memoData ?? []) as {
      source_id: string;
      memo: string;
    }[]) {
      if (memoByPayment.get(row.source_id)) continue;
      const lead = "Payment received — ";
      if (!row.memo.startsWith(lead)) continue;
      const rest = row.memo.slice(lead.length);
      const sep = rest.indexOf(" — ");
      if (sep >= 0) memoByPayment.set(row.source_id, rest.slice(sep + 3));
    }
  }

  const { data: runsData } = await supabase
    .from("reconciliation_runs")
    .select(
      "id, association_id, created_at, status, mirror_total, ledger_total, difference",
    )
    .eq("association_id", associationId)
    .order("created_at", { ascending: false })
    .limit(5);
  const runs = (runsData ?? []) as unknown as ReconciliationRun[];

  const { data: enrollmentsData } = await supabase
    .from("autopay_enrollments")
    .select(
      "id, association_id, unit_id, owner_id, method, status, stripe_customer_id, stripe_payment_method_id, created_at",
    )
    .eq("association_id", associationId)
    .order("created_at", { ascending: false });
  const enrollments = (enrollmentsData ?? []) as unknown as AutopayEnrollment[];

  const { data: openChargesData } = await supabase
    .from("charges")
    .select("id, unit_id, period, amount, status")
    .eq("association_id", associationId)
    .in("status", ["open", "partially_paid"])
    .order("due_date", { ascending: true });
  const openCharges = (openChargesData ?? []) as unknown as Pick<
    Charge,
    "id" | "unit_id" | "period" | "amount" | "status"
  >[];

  const onboardingBound = startOnboarding.bind(null, associationId);
  const refreshBound = refreshConnectStatus.bind(null, associationId);
  const dashboardBound = openStripeDashboard.bind(null, associationId);
  const cardsBound = setCardsEnabled.bind(null, associationId);
  const reconBound = runReconciliation.bind(null, associationId);
  const manualBound = recordManualPayment.bind(null, associationId);
  const reverseBound = reverseManualPayment.bind(null, associationId);
  const autopayBound = runAutopay.bind(null, associationId);

  return (
    <>
      <h1>Payments</h1>
      <p className="muted">
        Owners pay into the association&rsquo;s own Stripe account — the
        association is the merchant of record and DuesLedger never holds
        the money. Processing fees are passed through at Stripe&rsquo;s exact
        cost and shown to the owner before they pay.
      </p>
      {error ? <div className="notice error">{error}</div> : null}
      {notice ? <div className="notice info">{notice}</div> : null}
      {connect === "returned" ? (
        <div className="notice info">
          Welcome back from Stripe. Use “Refresh status” below to update
          the connection status.
        </div>
      ) : null}
      {fixture ? (
        <div className="notice warn">
          This install is in <strong>fixture mode</strong> — no Stripe keys
          are configured, so no real money can move. The pay screens, fee
          quotes, and ledger logic all work, and test buttons drive the
          same state machine the live webhooks will. See the README
          go-live list for what the owner must supply to turn on real
          payments.
        </div>
      ) : null}

      <div className="card">
        <h2>Stripe connection</h2>
        <p>
          Status: {statusBadge(association.stripe_onboarding_status)}
          {association.stripe_connect_account_id ? (
            <span className="small muted">
              {" "}
              · account {association.stripe_connect_account_id}
            </span>
          ) : null}
        </p>
        {association.stripe_onboarding_status === "not_started" ? (
          <p className="muted">
            Connect the association&rsquo;s bank through Stripe before owners
            can pay online. Stripe asks for the association&rsquo;s tax ID and
            a board member&rsquo;s details — that information goes to Stripe,
            never to DuesLedger.
          </p>
        ) : null}
        {association.stripe_onboarding_status === "pending" ? (
          <p className="muted">
            Onboarding is started but not finished — Stripe still needs
            information before payouts can flow.
          </p>
        ) : null}
        {association.stripe_onboarding_status === "restricted" ? (
          <p className="muted">
            Stripe needs more information before it will release payouts.
            Finish onboarding to clear this.
          </p>
        ) : null}
        <div className="btn-row">
          <form action={onboardingBound}>
            <button className="btn" type="submit" disabled={fixture}>
              {association.stripe_connect_account_id
                ? "Continue Stripe onboarding"
                : "Connect with Stripe"}
            </button>
          </form>
          {association.stripe_connect_account_id ? (
            <>
              <form action={refreshBound}>
                <button className="btn secondary" type="submit" disabled={fixture}>
                  Refresh status
                </button>
              </form>
              <form action={dashboardBound}>
                <button className="btn secondary" type="submit" disabled={fixture}>
                  Open Stripe dashboard
                </button>
              </form>
            </>
          ) : null}
        </div>
        <form action={cardsBound}>
          <label>
            <input
              type="checkbox"
              name="cards_enabled"
              defaultChecked={association.cards_enabled}
            />{" "}
            Allow card payments (owners see the card fee — 2.9% + $0.30,
            at cost — before paying). Bank transfer (ACH) is always on
            and cheaper: 0.8%, capped at $5.
          </label>
          <div className="btn-row">
            <button className="btn secondary" type="submit">
              Save card setting
            </button>
          </div>
        </form>
      </div>

      <div className="card">
        <h2>Record a check or cash payment</h2>
        <p className="muted small">
          For money that arrived outside Stripe. It posts to the ledger
          through exactly the same path as an online payment.
        </p>
        <form action={manualBound}>
          <label>
            Unit
            <select name="unit_id" required defaultValue="">
              <option value="" disabled>
                Pick a unit
              </option>
              {units.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.unit_label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Apply to charge (optional — oldest open charge if blank)
            <select name="charge_id" defaultValue="">
              <option value="">Oldest open charge</option>
              {openCharges.map((c) => (
                <option key={c.id} value={c.id}>
                  {unitLabel.get(c.unit_id) ?? ""} · {c.period} ·{" "}
                  {formatMoney(c.amount)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Method
            <select name="method" defaultValue="check">
              <option value="check">Check</option>
              <option value="cash">Cash</option>
              <option value="other">Other</option>
            </select>
          </label>
          <label>
            Amount received
            <input type="text" name="amount" inputMode="decimal" required placeholder="250.00" />
          </label>
          <label>
            Check # (optional)
            <input type="text" name="check_number" placeholder="e.g. 1234" />
          </label>
          <label>
            Memo (optional)
            <input type="text" name="memo" placeholder="Anything to remember about this payment" />
          </label>
          <div className="btn-row">
            <button className="btn" type="submit">
              Record payment
            </button>
          </div>
        </form>
      </div>

      <div className="card">
        <h2>Recent payments</h2>
        {payments.length === 0 ? (
          <p className="muted">No payments yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Unit</th>
                <th>Method</th>
                <th>Status</th>
                <th>Total paid</th>
                <th>Fee</th>
                <th>To dues</th>
                <th>Note</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {payments.map((p) => {
                const manual =
                  !p.stripe_payment_intent_id &&
                  ["check", "cash", "other"].includes(p.method);
                const reversed =
                  manual && (p.status === "returned" || p.status === "refunded");
                const reversible = manual && p.status === "succeeded";
                return (
                <tr key={p.id}>
                  <td className="small">
                    {new Date(p.created_at).toLocaleDateString("en-US")}
                  </td>
                  <td>{unitLabel.get(p.unit_id) ?? "—"}</td>
                  <td>{p.method === "ach" ? "Bank (ACH)" : p.method}</td>
                  <td>
                    {reversed ? (
                      <span className="badge warn">reversed</span>
                    ) : (
                      statusBadge(p.status)
                    )}
                  </td>
                  <td>{formatMoney(p.amount)}</td>
                  <td>{formatMoney(p.processing_fee)}</td>
                  <td>
                    {formatMoney(toNumber(p.amount) - toNumber(p.processing_fee))}
                  </td>
                  <td className="small muted">
                    {[
                      p.check_number ? `Check #${p.check_number}` : null,
                      memoByPayment.get(p.id) ?? null,
                      p.failure_reason ?? null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </td>
                  <td>
                    {reversible ? (
                      <details>
                        <summary>Reverse</summary>
                        <form action={reverseBound}>
                          <input
                            type="hidden"
                            name="payment_id"
                            value={p.id}
                          />
                          <label>
                            Reason
                            <input
                              type="text"
                              name="reason"
                              placeholder="e.g. entered twice — the real check is below"
                            />
                          </label>
                          <div className="btn-row">
                            <button className="btn danger" type="submit">
                              Reverse this payment
                            </button>
                          </div>
                          <p className="small muted">
                            Posts the offsetting entries and the charge is
                            owed again; the original stays on the books.
                            Online payments can&rsquo;t be reversed here —
                            those reverse through the bank.
                          </p>
                        </form>
                      </details>
                    ) : null}
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <h2>Autopay</h2>
        {enrollments.length === 0 ? (
          <p className="muted">
            No owners are on autopay yet. Owners enroll from their Pay
            page; each run charges every active enrollment for what its
            unit currently owes, with the at-cost fee disclosed at
            enrollment.
          </p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Unit</th>
                <th>Method</th>
                <th>Status</th>
                <th>Since</th>
              </tr>
            </thead>
            <tbody>
              {enrollments.map((e) => (
                <tr key={e.id}>
                  <td>{unitLabel.get(e.unit_id) ?? "—"}</td>
                  <td>{e.method === "ach" ? "Bank (ACH)" : e.method}</td>
                  <td>{statusBadge(e.status)}</td>
                  <td className="small">
                    {new Date(e.created_at).toLocaleDateString("en-US")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <form action={autopayBound}>
          <div className="btn-row">
            <button className="btn" type="submit">
              Run autopay now
            </button>
          </div>
        </form>
      </div>

      <div className="card">
        <h2>Match the bank statement</h2>
        <p className="muted small">
          Compares what Stripe says succeeded (the payment records) with
          what actually posted to the ledger. Any difference is flagged —
          it is never silently adjusted.
        </p>
        <form action={reconBound}>
          <div className="btn-row">
            <button className="btn" type="submit">
              Run reconciliation check
            </button>
          </div>
        </form>
        {runs.length === 0 ? (
          <p className="muted">No runs yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Result</th>
                <th>Stripe-side</th>
                <th>Ledger</th>
                <th>Difference</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <td className="small">
                    {new Date(r.created_at).toLocaleString("en-US", {
                      timeZoneName: "short",
                    })}
                  </td>
                  <td>{statusBadge(r.status)}</td>
                  <td>{formatMoney(r.mirror_total)}</td>
                  <td>{formatMoney(r.ledger_total)}</td>
                  <td>{formatMoney(r.difference)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
