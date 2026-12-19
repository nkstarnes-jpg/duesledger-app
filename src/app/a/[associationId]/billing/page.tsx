import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import {
  FOUNDING_PROMOTION_CODE,
  FOUNDING_TRIAL_DAYS,
  billingConfigured,
} from "@/lib/stripe/billing";
import type { Subscription } from "@/lib/types";
import { openBillingPortal, startBillingCheckout } from "./actions";

const STATUS_LABEL: Record<string, string> = {
  pilot: "Pilot — free",
  active: "Active",
  past_due: "Past due",
  cancelled: "Cancelled",
};

const STATUS_BADGE: Record<string, string> = {
  pilot: "",
  active: "ok",
  past_due: "warn",
  cancelled: "error",
};

function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(iso));
}

export default async function BillingPage({
  params,
  searchParams,
}: {
  params: Promise<{ associationId: string }>;
  searchParams: Promise<{
    error?: string;
    notice?: string;
    billing?: string;
  }>;
}) {
  const { associationId } = await params;
  const sp = await searchParams;

  const board = await getBoardMembership(associationId);
  if (!board) notFound();

  const supabase = await createClient();
  const { data } = await supabase
    .from("subscriptions")
    .select(
      "id, association_id, stripe_customer_id, stripe_subscription_id, plan, billing_interval, status, is_pilot, founding_board, current_period_end, trial_end, created_at, updated_at",
    )
    .eq("association_id", associationId)
    .maybeSingle();
  const subscription = (data as Subscription | null) ?? null;

  const configured = billingConfigured();
  const status = subscription?.status ?? "pilot";
  const hasSubscription = Boolean(subscription?.stripe_subscription_id);
  const startCheckout = startBillingCheckout.bind(null, associationId);
  const portal = openBillingPortal.bind(null, associationId);

  return (
    <>
      <h1>Billing</h1>
      <p className="muted">
        DuesLedger itself costs one flat price — $39 a month, or $468 a
        year — charged to the association on DuesLedger&rsquo;s own
        Stripe account. This is separate from owner dues, which always
        settle directly to your association&rsquo;s bank account.
      </p>
      {sp.error ? <div className="banner error">{sp.error}</div> : null}
      {sp.notice ? <div className="banner ok">{sp.notice}</div> : null}
      {sp.billing === "success" ? (
        <div className="banner ok">
          You&rsquo;re subscribed — thank you. Stripe emailed the receipt;
          the status below catches up within a few seconds.
        </div>
      ) : null}
      {sp.billing === "cancelled" ? (
        <div className="banner warn">
          Checkout was cancelled — nothing was charged. You can start
          again whenever you&rsquo;re ready.
        </div>
      ) : null}

      <div className="card">
        <h2>Your plan</h2>
        <table>
          <tbody>
            <tr>
              <th>Plan</th>
              <td>
                Flat 39 —{" "}
                {subscription?.billing_interval === "annual"
                  ? "$468 / year"
                  : "$39 / month"}
              </td>
            </tr>
            <tr>
              <th>Status</th>
              <td>
                <span className={`badge ${STATUS_BADGE[status]}`}>
                  {STATUS_LABEL[status]}
                </span>
                {subscription?.founding_board ? (
                  <>
                    {" "}
                    <span className="badge">Founding Board</span>
                  </>
                ) : null}
              </td>
            </tr>
            {status === "pilot" && subscription?.trial_end ? (
              <tr>
                <th>Trial ends</th>
                <td>{fmtDate(subscription.trial_end)}</td>
              </tr>
            ) : null}
            {hasSubscription ? (
              <tr>
                <th>Next charge</th>
                <td>{fmtDate(subscription?.current_period_end ?? null)}</td>
              </tr>
            ) : null}
          </tbody>
        </table>

        {!configured ? (
          <p className="muted">
            Billing isn&rsquo;t switched on for this install yet, so pilot
            associations run free. When it is, subscribing happens on
            Stripe&rsquo;s secure checkout — this page never asks for a
            card number.
          </p>
        ) : hasSubscription ? (
          <>
            <p className="muted small">
              Payment method, invoices, plan changes, and cancellation
              all live in Stripe&rsquo;s billing portal — one click, no
              card forms here.
            </p>
            <form action={portal}>
              <div className="btn-row">
                <button className="btn" type="submit">
                  Manage billing in Stripe
                </button>
              </div>
            </form>
          </>
        ) : (
          <>
            <div className="grid">
              <form action={startCheckout}>
                <input type="hidden" name="interval" value="monthly" />
                <div className="card">
                  <h3>Monthly</h3>
                  <p className="fund-balance">$39<span className="muted">/mo</span></p>
                  <p className="muted small">
                    Pay by card or bank account, cancel anytime in the
                    portal.
                  </p>
                  <button className="btn" type="submit">
                    Subscribe monthly
                  </button>
                </div>
              </form>
              <form action={startCheckout}>
                <input type="hidden" name="interval" value="annual" />
                <div className="card">
                  <h3>Annual</h3>
                  <p className="fund-balance">$468<span className="muted">/yr</span></p>
                  <p className="muted small">
                    One payment a year by bank account (ACH) — card
                    accepted too. Same flat price, no discount games.
                  </p>
                  <button className="btn" type="submit">
                    Subscribe annually
                  </button>
                </div>
              </form>
            </div>
            <p className="muted small">
              Have a promotion code? Enter it in the promo-code field on
              Stripe&rsquo;s checkout page.
            </p>
          </>
        )}
      </div>

      <div className="card">
        <h2>Founding Boards</h2>
        <p>
          Pilot boards onboard as <strong>Founding Boards</strong> at $0
          until they convert. Two ways to apply it, both on
          Stripe-hosted pages:
        </p>
        <ol>
          <li>
            <strong>At checkout:</strong> pick Monthly or Annual above,
            then type <code>{FOUNDING_PROMOTION_CODE}</code> into the
            promotion-code field on Stripe&rsquo;s checkout page. The
            code takes 100% off the first 3 months.
          </li>
          <li>
            <strong>One click:</strong> use the Founding Board checkout
            button below — it applies {FOUNDING_PROMOTION_CODE}{" "}
            automatically and adds a {FOUNDING_TRIAL_DAYS}-day free
            trial before the first charge.
          </li>
        </ol>
        {configured && !hasSubscription ? (
          <form action={startCheckout}>
            <input type="hidden" name="interval" value="monthly" />
            <input type="hidden" name="founding" value="1" />
            <div className="btn-row">
              <button className="btn secondary" type="submit">
                Founding Board checkout (monthly, code applied)
              </button>
            </div>
          </form>
        ) : null}
        <p className="muted small">
          After the trial and the free months, the plan converts to the
          regular flat $39/mo (or $468/yr on annual) unless it is
          cancelled in the Stripe portal. No charge ever happens without
          the payment details the board itself entered at checkout.
        </p>
      </div>
    </>
  );
}
