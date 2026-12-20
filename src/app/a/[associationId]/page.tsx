import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import {
  ensureCurrentPeriodCharges,
  getChargeBalances,
  periodLabel,
} from "@/lib/charges";
import { formatMoney, toNumber } from "@/lib/format";
import type { FundBalance, ReserveStatus } from "@/lib/types";
import AddToHomeScreen from "@/components/AddToHomeScreen";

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
    // Filled in below once the uninvited owners are counted.
    invites: false,
  };

  // Fund figures on this page are CASH (fund_cash_balances): money
  // that has actually arrived minus money that has actually gone out.
  // What owners have been billed but have not paid yet is NOT in these
  // numbers — it is the "Owed by owners" card below. The accrual book
  // balance (fund_balances) lives in the export and the packet, where
  // the books belong.
  const { data: funds } = await supabase
    .from("fund_cash_balances")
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

  // Owners still to invite, counted with the same tests
  // invite_owners uses (migration 28): current owners with an email
  // who are not paper-only, have not signed in, and have no invite
  // stamp yet. While any remain, the "Finish setting up" card stays
  // up with the invite as its finishing item — even when the other
  // three steps are done.
  const { count: uninvitedCount } = await supabase
    .from("owners")
    .select("id", { count: "exact", head: true })
    .eq("association_id", associationId)
    .is("ownership_end", null)
    .not("email", "is", null)
    .neq("email", "")
    .eq("paper_only", false)
    .is("portal_user_id", null)
    .is("invited_at", null);
  setupDone.invites = (uninvitedCount ?? 0) === 0;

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
  const showSetupCard =
    !!board && (!setupAllDone || (uninvitedCount ?? 0) > 0);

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

  // Owed by owners: every charge's balance (amount + late fees −
  // payments applied, the shared computation in lib/charges), summed
  // over the charges that still owe something. This is the money that
  // has been billed but has NOT arrived — kept out of the cash cards
  // above and shown as its own number instead.
  const { data: chargesData } = await supabase
    .from("charges")
    .select("id, amount")
    .eq("association_id", associationId);
  const allCharges = (chargesData ?? []) as unknown as {
    id: string;
    amount: number;
  }[];
  const chargeBalances = await getChargeBalances(supabase, allCharges);
  const owedByOwners = allCharges.reduce(
    (sum, c) => sum + Math.max(chargeBalances.get(c.id)?.balance ?? 0, 0),
    0,
  );

  // Money on its way in: payments the bank has not settled yet. The
  // cash balances above only count settled money, so without this
  // line a treasurer can think a payment never happened.
  const { data: pendingPaymentsData } = await supabase
    .from("payments")
    .select("amount")
    .eq("association_id", associationId)
    .in("status", ["pending", "processing"]);
  const pendingInTotal = (
    (pendingPaymentsData ?? []) as unknown as { amount: number }[]
  ).reduce((sum, p) => sum + toNumber(p.amount), 0);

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
          <p style={{ margin: "0.5rem 0" }}>
            {setupDone.invites ? "✓ " : "→ "}
            <Link href={`/a/${associationId}/setup?step=5`}>
              Invite your owners
            </Link>
            {setupDone.invites ? (
              <span className="muted small"> — done</span>
            ) : (
              <span className="muted small">
                {" "}
                — {uninvitedCount} still to invite
              </span>
            )}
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
            Cash in the bank. Day-to-day money: bills, lawn, insurance.
            Counted only once it has actually arrived — straight from
            the ledger, it cannot be edited by hand.
          </p>
        </div>
        <div className="card fund-card">
          <div className="fund-label">Reserve fund</div>
          <div className="fund-balance">{formatMoney(reserveTotal)}</div>
          <p className="muted small">
            Cash in the bank. The roof-and-repairs fund, kept legally
            separate from operating money.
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
          <div className="fund-label">Owed by owners</div>
          <div className="fund-balance">{formatMoney(owedByOwners)}</div>
          <p className="muted small">
            Still to collect. Dues and late fees owners have been billed
            but have not paid yet — not counted in the cash above until
            it arrives.
          </p>
          <div className="btn-row">
            <Link
              className="btn secondary"
              href={`/a/${associationId}/delinquency`}
            >
              Who&rsquo;s behind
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

      {pendingInTotal > 0 ? (
        <p className="muted small">
          {formatMoney(pendingInTotal)} is on its way in (bank payments
          settling).
        </p>
      ) : null}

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
              Free while you get set up. Subscribe any time; it&rsquo;s a
              flat $39/month.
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

      {/* Bottom of Home (Nick, Dec 20, 2026): the fund balances are
          the first thing on this page; the home-screen shortcut sits
          underneath everything. */}
      <AddToHomeScreen />
    </>
  );
}
