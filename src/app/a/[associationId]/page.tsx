import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { ensureCurrentPeriodCharges, periodLabel } from "@/lib/charges";
import { formatMoney, toNumber } from "@/lib/format";
import type { FundBalance, ReserveStatus } from "@/lib/types";

export default async function DashboardPage({
  params,
}: {
  params: Promise<{ associationId: string }>;
}) {
  const { associationId } = await params;
  const supabase = await createClient();

  // Charges post themselves: a board member opening Home posts the
  // current period's dues if they are not posted yet (idempotent —
  // it can never double-post). Owners never trigger this.
  const board = await getBoardMembership(associationId);
  const autoPosted = board
    ? await ensureCurrentPeriodCharges(associationId)
    : null;

  // Setup state for the "Finish setting up" card: real state only —
  // units on the books, a dues schedule, the bank connected.
  const { count: unitCount } = await supabase
    .from("units")
    .select("id", { count: "exact", head: true })
    .eq("association_id", associationId);
  const { data: stripeData } = await supabase
    .from("associations")
    .select("stripe_onboarding_status")
    .eq("id", associationId)
    .maybeSingle();
  const setupDone = {
    units: (unitCount ?? 0) > 0,
    // Filled in below once the current schedule is read.
    dues: false,
    bank: stripeData?.stripe_onboarding_status === "active",
  };

  const { data: funds } = await supabase
    .from("fund_balances")
    .select(
      "association_id, fund_id, fund_type, name, parent_fund_id, is_system, balance",
    )
    .eq("association_id", associationId)
    .order("fund_type", { ascending: true })
    .order("name", { ascending: true });

  const fundRows = (funds ?? []) as unknown as FundBalance[];
  const operating = fundRows.find(
    (f) => f.is_system && f.fund_type === "operating",
  );
  // Every reserve fund counts — sub-funds hold their own ledger entries,
  // so summing only the roots would understate the reserve the moment a
  // transfer moves money into a component sub-fund.
  const reserveTotal = fundRows
    .filter((f) => f.fund_type === "reserve")
    .reduce((sum, f) => sum + toNumber(f.balance), 0);

  const { data: reserveStatusData } = await supabase
    .from("association_reserve_status")
    .select(
      "association_id, reserve_balance, study_id, study_type, study_date, next_due_date, component_count, required_total, percent_funded, shortfall, underfunded",
    )
    .eq("association_id", associationId)
    .maybeSingle();
  const reserveStatus = reserveStatusData as unknown as ReserveStatus | null;

  const { count: ownerCount } = await supabase
    .from("owners")
    .select("id", { count: "exact", head: true })
    .eq("association_id", associationId)
    .is("ownership_end", null);

  const { data: dues } = await supabase
    .from("dues_schedules")
    .select("name, amount_per_unit, cadence")
    .eq("association_id", associationId)
    .is("effective_to", null)
    .order("effective_from", { ascending: false })
    .limit(1)
    .maybeSingle();
  setupDone.dues = !!dues;
  const setupAllDone = setupDone.units && setupDone.dues && setupDone.bank;
  const showSetupCard = !!board && !setupAllDone;

  const { data: subscriptionData } = await supabase
    .from("subscriptions")
    .select("status, billing_interval, founding_board")
    .eq("association_id", associationId)
    .maybeSingle();
  const subscription = subscriptionData as {
    status: string;
    billing_interval: string;
    founding_board: boolean;
  } | null;

  if (!operating && fundRows.length === 0) {
    // Association exists (layout checked membership) but funds are missing —
    // should not happen because create_association makes them atomically.
    notFound();
  }

  return (
    <>
      {autoPosted ? (
        <div className="notice info">
          {periodLabel(autoPosted.period)} dues posted:{" "}
          {formatMoney(autoPosted.totalAmount)} across {autoPosted.created}{" "}
          unit{autoPosted.created === 1 ? "" : "s"}.
        </div>
      ) : null}

      {showSetupCard ? (
        <div className="card">
          <h2>Finish setting up</h2>
          <p className="muted">
            A few one-time steps, one at a time. You can stop and come
            back — nothing here is urgent until the first dues run.
          </p>
          <p style={{ margin: "0.5rem 0" }}>
            {setupDone.units ? "✓ " : "→ "}
            <Link href={`/a/${associationId}/setup?step=2`}>
              Add your units and owners
            </Link>
            {setupDone.units ? <span className="muted small"> — done</span> : null}
          </p>
          <p style={{ margin: "0.5rem 0" }}>
            {setupDone.dues ? "✓ " : "→ "}
            <Link href={`/a/${associationId}/setup?step=3`}>
              Set the dues amount
            </Link>
            {setupDone.dues ? <span className="muted small"> — done</span> : null}
          </p>
          <p style={{ margin: "0.5rem 0" }}>
            {setupDone.bank ? "✓ " : "→ "}
            <Link href={`/a/${associationId}/setup?step=4`}>
              Connect the bank so owners can pay online
            </Link>
            {setupDone.bank ? <span className="muted small"> — done</span> : null}
          </p>
          <div className="btn-row">
            <Link className="btn" href={`/a/${associationId}/setup`}>
              Finish setting up →
            </Link>
          </div>
        </div>
      ) : null}

      <div className="grid">
        <div className="card fund-card">
          <div className="fund-label">Operating fund</div>
          <div className="fund-balance">
            {formatMoney(operating ? toNumber(operating.balance) : 0)}
          </div>
          <p className="muted small">
            Day-to-day money: bills, lawn, insurance. Straight from the
            ledger — it cannot be edited by hand.
          </p>
        </div>
        <div className="card fund-card">
          <div className="fund-label">Reserve fund</div>
          <div className="fund-balance">{formatMoney(reserveTotal)}</div>
          <p className="muted small">
            The roof-and-repairs fund, kept legally separate from operating
            money.
            {reserveStatus?.study_id &&
            reserveStatus.percent_funded !== null &&
            reserveStatus.percent_funded !== undefined ? (
              <>
                {" "}
                <strong>
                  {toNumber(reserveStatus.percent_funded)}% funded
                </strong>{" "}
                against the study&rsquo;s{" "}
                {formatMoney(reserveStatus.required_total)} required.
                {reserveStatus.underfunded ? (
                  <>
                    {" "}
                    <span className="badge warn">Underfunded</span>{" "}
                    {formatMoney(reserveStatus.shortfall)} short.
                  </>
                ) : null}
              </>
            ) : (
              " Record a reserve study on the Reserves page to see the percent-funded picture."
            )}
          </p>
          <div className="btn-row">
            <Link
              className="btn secondary"
              href={`/a/${associationId}/reserves`}
            >
              Reserve tracker
            </Link>
          </div>
        </div>
        <div className="card fund-card">
          <div className="fund-label">Roster</div>
          <div className="fund-balance">{ownerCount ?? 0}</div>
          <p className="muted small">
            current owners on the books.
            {dues
              ? ` Current dues: ${formatMoney(toNumber(dues.amount_per_unit))} per unit, ${dues.cadence}.`
              : " No dues schedule yet — add one on the Dues page."}
          </p>
          <div className="btn-row">
            <Link className="btn secondary" href={`/a/${associationId}/roster`}>
              View roster
            </Link>
            <Link className="btn secondary" href={`/a/${associationId}/import`}>
              Import a roster
            </Link>
          </div>
        </div>
      </div>

      <div className="card">
        <h2>DuesLedger billing</h2>
        <p className="muted">
          {subscription?.status === "active" ? (
            <>
              Subscription <strong>active</strong> —{" "}
              {subscription.billing_interval === "annual"
                ? "$468/year"
                : "$39/month"}
              , flat, no per-unit fees.
              {subscription.founding_board ? " Founding Board." : ""}
            </>
          ) : subscription?.status === "past_due" ? (
            <>
              Subscription <strong>past due</strong> — update the payment
              method on the Billing page so the association stays live.
            </>
          ) : subscription?.status === "cancelled" ? (
            <>
              Subscription <strong>cancelled</strong> — resubscribe on
              the Billing page to restore full service.
            </>
          ) : (
            <>
              Pilot — running free
              {subscription?.founding_board
                ? " as a Founding Board"
                : ""}
              . Subscribe any time; it&rsquo;s a flat $39/month.
            </>
          )}
        </p>
        <div className="btn-row">
          <Link
            className="btn secondary"
            href={`/a/${associationId}/billing`}
          >
            Billing
          </Link>
        </div>
      </div>

      <div className="card">
        <h2>Where things stand</h2>
        <p className="muted">
          Accounts, roster, and the two-fund ledger are live (Phase 1),
          and so is dues collection (Phase 2): charges post themselves
          each period, the association&rsquo;s own Stripe account
          connects on the Payments page, and owners pay from their Pay
          dues page. Phase 3
          adds the reserve tracker (percent-funded against the study),
          bank reconciliation, and the one-click treasurer packet on the
          Packet page. Phase 4 adds owner ballots (Polls &amp; Votes) and
          expense tracking; Phase 5 adds the Florida compliance calendar,
          resale packets, the full export, projects, and announcements —
          and this dashboard&rsquo;s Billing page is where the flat $39
          subscription lives.
        </p>
      </div>
    </>
  );
}
