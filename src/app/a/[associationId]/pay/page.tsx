import { createClient } from "@/lib/supabase/server";
import { getChargeBalances } from "@/lib/charges";
import { formatMoney, toNumber } from "@/lib/format";
import { fixtureMode } from "@/lib/stripe/server";
import { quotePayment } from "@/lib/stripe/fees";
import type {
  AutopayEnrollment,
  Charge,
  Owner,
  Payment,
  Unit,
  UnitBalance,
} from "@/lib/types";
import { Fragment } from "react";
import { claimMyUnit, setAutopay, simulatePayment, startPayment } from "./actions";
import { emailSendingReady } from "@/lib/email/provider";
import AddToHomeScreen from "@/components/AddToHomeScreen";
import QuestionsCard from "./QuestionsCard";
import YourAssociation from "./YourAssociation";

interface ChargeWithOwed extends Charge {
  owed: number;
  fees: number;
}

export default async function PayPage({
  params,
  searchParams,
}: {
  params: Promise<{ associationId: string }>;
  searchParams: Promise<{
    error?: string;
    notice?: string;
    paid?: string;
    canceled?: string;
    autopay?: string;
    fixture_payment?: string;
  }>;
}) {
  const { associationId } = await params;
  const sp = await searchParams;
  const fixture = fixtureMode();

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { data: assocData } = await supabase
    .from("associations")
    .select("stripe_connect_account_id, stripe_onboarding_status, cards_enabled, questions_enabled")
    .eq("id", associationId)
    .maybeSingle();
  const cardsEnabled = assocData?.cards_enabled === true;
  // The Ask-the-board door opens only when BOTH the board's switch
  // is on and email sending is ready — the door's helper text
  // promises replies by email, and it does not open until that
  // promise is true (migration 27 carries the same rule).
  const askOpen =
    assocData?.questions_enabled === true && emailSendingReady();
  const onlineReady =
    fixture || assocData?.stripe_onboarding_status === "active";

  const { data: myOwnersData } = await supabase
    .from("owners")
    .select(
      "id, association_id, unit_id, display_name, email, phone, mailing_address, ownership_start, ownership_end",
    )
    .eq("association_id", associationId)
    .eq("portal_user_id", user?.id ?? "")
    .is("ownership_end", null);
  const myOwners = (myOwnersData ?? []) as unknown as Owner[];

  // Units for everything below (payment cards + Your association).
  const myUnitIds = myOwners.map((o) => o.unit_id);
  const { data: myUnitsData } = await supabase
    .from("units")
    .select("id, association_id, unit_label, building, dues_amount_override, created_at")
    .eq("association_id", associationId)
    .in(
      "id",
      myUnitIds.length > 0
        ? myUnitIds
        : ["00000000-0000-0000-0000-000000000000"],
    );
  const unitById = new Map(
    ((myUnitsData ?? []) as unknown as Unit[]).map((u) => [u.id, u]),
  );

  // Unclaimed owner records whose email matches this login: the board
  // typed the owner's email on the roster, but the owner has not
  // linked it to their login yet. Those get the one-tap claim card
  // below instead of a dead end.
  let unclaimed: { owner: Owner; unit: Unit | null }[] = [];
  if (myOwners.length === 0 && user?.email) {
    const { data: unclaimedData } = await supabase
      .from("owners")
      .select(
        "id, association_id, unit_id, display_name, email, phone, mailing_address, ownership_start, ownership_end, portal_user_id",
      )
      .eq("association_id", associationId)
      .ilike("email", user.email)
      .is("portal_user_id", null)
      .is("ownership_end", null);
    const unclaimedOwners = (unclaimedData ?? []) as unknown as (Owner & {
      portal_user_id: string | null;
    })[];
    if (unclaimedOwners.length > 0) {
      const { data: unclaimedUnitsData } = await supabase
        .from("units")
        .select("id, association_id, unit_label, building, dues_amount_override, created_at")
        .in("id", unclaimedOwners.map((o) => o.unit_id));
      const unclaimedUnitById = new Map(
        ((unclaimedUnitsData ?? []) as unknown as Unit[]).map((u) => [u.id, u]),
      );
      unclaimed = unclaimedOwners.map((owner) => ({
        owner,
        unit: unclaimedUnitById.get(owner.unit_id) ?? null,
      }));
    }
  }

  const startBound = startPayment.bind(null, associationId);
  const simulateBound = simulatePayment.bind(null, associationId);
  const autopayBound = setAutopay.bind(null, associationId);
  const claimBound = claimMyUnit.bind(null, associationId);

  return (
    <>
      <h1>Pay dues</h1>
      <p className="muted">
        Your balance, straight from the association&rsquo;s ledger. Bank
        transfer (ACH) is the cheapest way to pay; the exact Stripe fee
        is always shown before you pay and is charged at cost — never
        marked up.
      </p>
      {sp.error ? <div className="notice error">{sp.error}</div> : null}
      {sp.notice ? <div className="notice info">{sp.notice}</div> : null}
      {sp.paid ? (
        <div className="notice info">
          Thank you — your payment is on its way. Bank transfers take a
          few days to settle; your balance updates when the bank confirms.
        </div>
      ) : null}
      {/* Receipt moment (Nick, Dec 20, 2026): right after a payment,
          the home-screen card sits directly under the confirmation —
          the owner is thinking "I'll do this again next month." On a
          plain visit it renders below the pay card instead (see the
          bottom of this page); never both. */}
      {sp.paid ? <AddToHomeScreen /> : null}
      {sp.canceled ? (
        <div className="notice warn">
          Payment canceled — nothing was charged.
        </div>
      ) : null}
      {sp.autopay === "on" ? (
        <div className="notice info">
          Thank you — your bank details are saved with Stripe. Autopay
          turns on as soon as Stripe confirms them (usually a moment);
          it will show as ON below.
        </div>
      ) : null}
      {sp.autopay === "canceled" ? (
        <div className="notice warn">
          Autopay setup canceled — nothing was saved, and nothing will
          be charged.
        </div>
      ) : null}
      {!onlineReady ? (
        <div className="notice warn">
          Online payment is not fully set up for this association yet.
          You can still pay by check — ask your board where to send it.
        </div>
      ) : null}

      {myOwners.length === 0 && unclaimed.length === 0 ? (
        <div className="card">
          <h2>No unit is linked to your login yet</h2>
          <p className="muted">
            Your board links your owner record to your login. Once they
            do, your balance and pay buttons appear here. (Board members:
            owner balances and payments live under People and Payments.)
          </p>
        </div>
      ) : null}

      {myOwners.length === 0
        ? unclaimed.map(({ owner, unit }) => (
            <div className="card" key={owner.id}>
              <h2>Is this your unit?</h2>
              <p>
                <strong>{unit?.unit_label ?? "Your unit"}</strong>
                {unit?.building ? (
                  <span className="muted"> · {unit.building}</span>
                ) : null}
                {" — "}listed under {owner.display_name}, with this
                login&rsquo;s email address on file.
              </p>
              <form action={claimBound}>
                <div className="btn-row">
                  <button className="btn" type="submit">
                    Yes — link this unit to my login
                  </button>
                </div>
              </form>
              <p className="small muted">
                Not yours? Don&rsquo;t tap — ask your board to check the
                email they have for the owner.
              </p>
            </div>
          ))
        : null}

      {await Promise.all(
        myOwners.map(async (owner) => {
          const unit = unitById.get(owner.unit_id) ?? null;

          const { data: balanceData } = await supabase
            .from("unit_balances")
            .select("association_id, unit_id, unit_label, balance")
            .eq("unit_id", owner.unit_id)
            .maybeSingle();
          const balance = toNumber(
            (balanceData as unknown as UnitBalance | null)?.balance,
          );

          const { data: chargesData } = await supabase
            .from("charges")
            .select(
              "id, association_id, unit_id, schedule_id, period, due_date, amount, operating_portion, reserve_portion, status, created_at",
            )
            .eq("unit_id", owner.unit_id)
            .in("status", ["open", "partially_paid"])
            .order("due_date", { ascending: true });
          const openChargesRaw = (chargesData ?? []) as unknown as Charge[];

          // Still owed means the whole balance — dues remainder PLUS
          // any late fee on the charge — computed the shared way so
          // this page, Dues, and Who's behind can never disagree.
          const balancesByCharge = await getChargeBalances(
            supabase,
            openChargesRaw,
          );
          const openCharges: ChargeWithOwed[] = openChargesRaw
            .map((c) => ({
              ...c,
              fees: balancesByCharge.get(c.id)?.fees ?? 0,
              owed: balancesByCharge.get(c.id)?.balance ?? 0,
            }))
            .filter((c) => c.owed > 0);

          const { data: enrollmentData } = await supabase
            .from("autopay_enrollments")
            .select(
              "id, association_id, unit_id, owner_id, method, status, stripe_customer_id, stripe_payment_method_id, created_at",
            )
            .eq("unit_id", owner.unit_id)
            .in("status", ["active", "paused"])
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
          const enrollment =
            (enrollmentData as unknown as AutopayEnrollment | null) ?? null;

          const { data: myPaymentsData } = await supabase
            .from("payments")
            .select(
              "id, association_id, unit_id, owner_id, charge_id, method, status, amount, processing_fee, fee_disclosed_at, stripe_payment_intent_id, stripe_connect_account_id, failure_code, failure_reason, is_autopay, received_at, created_at",
            )
            .eq("unit_id", owner.unit_id)
            .order("created_at", { ascending: false })
            .limit(10);
          const myPayments = (myPaymentsData ?? []) as unknown as Payment[];

          // Money already sent but not settled yet (a bank payment
          // takes a few days). The balance above only drops when the
          // bank confirms, so without this notice the unit looks
          // fully owed and the owner could pay a second time.
          const { data: pendingData } = await supabase
            .from("payments")
            .select("amount, method")
            .eq("unit_id", owner.unit_id)
            .in("status", ["pending", "processing"])
            .order("created_at", { ascending: false });
          const pendingPayments = (pendingData ?? []) as unknown as {
            amount: number;
            method: string;
          }[];
          const pendingTotal = pendingPayments.reduce(
            (sum, p) => sum + toNumber(p.amount),
            0,
          );
          const pendingMethods = new Set(
            pendingPayments.map((p) => p.method),
          );
          const pendingWord =
            pendingMethods.size === 1 && pendingMethods.has("card")
              ? "card payment"
              : pendingMethods.size === 1 && pendingMethods.has("ach")
                ? "bank payment"
                : "payment";
          const pendingNotice =
            pendingPayments.length === 1
              ? `Your ${formatMoney(pendingTotal)} ${pendingWord} is on its way — settling over the next few days. You don't need to pay again.`
              : pendingPayments.length > 1
                ? `Your ${pendingWord}s totaling ${formatMoney(pendingTotal)} are on their way — settling over the next few days. You don't need to pay again.`
                : null;
          const fixtureTestable = fixture
            ? myPayments.filter((p) =>
                ["pending", "processing", "succeeded"].includes(p.status),
              )
            : [];

          const balanceQuoteAch =
            balance > 0 ? quotePayment(Math.round(balance * 100), "ach") : null;
          const balanceQuoteCard =
            balance > 0 ? quotePayment(Math.round(balance * 100), "card") : null;

          return (
            <Fragment key={owner.id}>
            <div className="card">
              <h2>
                {unit?.unit_label ?? "Your unit"} — balance{" "}
                {formatMoney(balance)}
              </h2>
              {pendingNotice ? (
                <div className="notice info">{pendingNotice}</div>
              ) : null}
              {balance <= 0 ? (
                <p className="muted">
                  You are paid up — nothing is owed. Thank you.
                </p>
              ) : (
                <>
                  <table>
                    <thead>
                      <tr>
                        <th>Period</th>
                        <th>Due</th>
                        <th>Charge</th>
                        <th>Still owed</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {openCharges.map((c) => {
                        const q = quotePayment(
                          Math.round(c.owed * 100),
                          "ach",
                        );
                        return (
                          <tr key={c.id}>
                            <td>{c.period}</td>
                            <td>{c.due_date}</td>
                            <td>
                              {formatMoney(c.amount)}
                              {c.fees > 0 ? (
                                <div className="small muted">
                                  + {formatMoney(c.fees)} late fee
                                </div>
                              ) : null}
                            </td>
                            <td>{formatMoney(c.owed)}</td>
                            <td>
                              <form action={startBound}>
                                <input type="hidden" name="unit_id" value={owner.unit_id} />
                                <input type="hidden" name="charge_id" value={c.id} />
                                <input type="hidden" name="method" value="ach" />
                                <button
                                  className="btn secondary"
                                  type="submit"
                                  disabled={!onlineReady}
                                >
                                  Pay {formatMoney(q.totalCents / 100)} by bank
                                </button>
                              </form>
                              <div className="small muted">
                                {c.fees > 0
                                  ? `${formatMoney(c.owed - c.fees)} dues + ${formatMoney(c.fees)} late fee — ${formatMoney(c.owed)} still owed + ${formatMoney(q.feeCents / 100)} Stripe fee`
                                  : `${formatMoney(c.owed)} dues + ${formatMoney(q.feeCents / 100)} Stripe fee`}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>

                  <h3>Pay the full balance</h3>
                  <form action={startBound}>
                    <input type="hidden" name="unit_id" value={owner.unit_id} />
                    <label>
                      <input type="radio" name="method" value="ach" defaultChecked />{" "}
                      Bank transfer (ACH)
                      {balanceQuoteAch
                        ? ` — ${formatMoney(balanceQuoteAch.totalCents / 100)} total (${formatMoney(balance)} dues + ${formatMoney(balanceQuoteAch.feeCents / 100)} Stripe fee, at cost)`
                        : ""}
                    </label>
                    <label>
                      <input
                        type="radio"
                        name="method"
                        value="card"
                        disabled={!cardsEnabled}
                      />{" "}
                      Card
                      {balanceQuoteCard
                        ? ` — ${formatMoney(balanceQuoteCard.totalCents / 100)} total (${formatMoney(balance)} dues + ${formatMoney(balanceQuoteCard.feeCents / 100)} Stripe fee, at cost)`
                        : ""}
                      {!cardsEnabled
                        ? " — not enabled by your board (bank transfer is cheaper anyway)"
                        : ""}
                    </label>
                    <div className="btn-row">
                      <button className="btn" type="submit" disabled={!onlineReady}>
                        Pay {formatMoney(balance)} in dues
                      </button>
                    </div>
                    <p className="small muted">
                      The fee shown is Stripe&rsquo;s exact charge, added to your
                      dues — DuesLedger does not mark it up. By paying you
                      agree to that fee; it is recorded on your payment
                      record.
                    </p>
                  </form>
                </>
              )}

              <h3>Autopay</h3>
              {(() => {
                const failedAutopay = myPayments.find(
                  (p) =>
                    p.is_autopay &&
                    (p.status === "failed" || p.status === "returned"),
                );
                return failedAutopay ? (
                  <div className="notice warn">
                    Your autopay payment of{" "}
                    {formatMoney(failedAutopay.amount)} didn&rsquo;t go
                    through
                    {failedAutopay.failure_reason
                      ? `: ${failedAutopay.failure_reason}`
                      : "."}{" "}
                    Your dues are still owed — you can pay above, and
                    autopay will try again on the next due date.
                  </div>
                ) : null;
              })()}
              {enrollment ? (
                <>
                  <p className="muted">
                    Autopay is{" "}
                    <strong>
                      {enrollment.status === "active" ? "ON" : "paused"}
                    </strong>{" "}
                    ({enrollment.method === "ach" ? "bank transfer" : "card"}).
                    Each run charges what this unit owes plus Stripe&rsquo;s
                    at-cost fee.
                  </p>
                  <div className="btn-row">
                    {enrollment.status === "active" ? (
                      <form action={autopayBound}>
                        <input type="hidden" name="unit_id" value={owner.unit_id} />
                        <input type="hidden" name="action" value="pause" />
                        <button className="btn secondary" type="submit">
                          Pause autopay
                        </button>
                      </form>
                    ) : (
                      <form action={autopayBound}>
                        <input type="hidden" name="unit_id" value={owner.unit_id} />
                        <input type="hidden" name="action" value="resume" />
                        <button className="btn secondary" type="submit">
                          Resume autopay
                        </button>
                      </form>
                    )}
                    <form action={autopayBound}>
                      <input type="hidden" name="unit_id" value={owner.unit_id} />
                      <input type="hidden" name="action" value="cancel" />
                      <button className="btn danger" type="submit">
                        Cancel autopay
                      </button>
                    </form>
                  </div>
                </>
              ) : (
                <form action={autopayBound}>
                  <input type="hidden" name="unit_id" value={owner.unit_id} />
                  <input type="hidden" name="action" value="enroll" />
                  <label>
                    Method
                    <select name="method" defaultValue="ach">
                      <option value="ach">Bank transfer (ACH) — cheapest</option>
                      <option value="card" disabled={!cardsEnabled}>
                        Card{!cardsEnabled ? " (not enabled by your board)" : ""}
                      </option>
                    </select>
                  </label>
                  <div className="btn-row">
                    <button className="btn secondary" type="submit">
                      Turn on autopay
                    </button>
                  </div>
                  <p className="small muted">
                    How autopay works: on each due date, we charge your
                    bank account for what this unit owes — dues plus any
                    late fee — plus Stripe&rsquo;s processing fee at
                    cost (the same fee shown on this page, never marked
                    up). We never charge more than you owe. Your bank
                    details go to Stripe, not to us. You can pause or
                    turn autopay off any time, right here.
                  </p>
                </form>
              )}

              {myPayments.length > 0 ? (
                <>
                  <h3>Your recent payments</h3>
                  <table>
                    <thead>
                      <tr>
                        <th>When</th>
                        <th>Method</th>
                        <th>Status</th>
                        <th>Total</th>
                        <th>Fee</th>
                        <th>Note</th>
                      </tr>
                    </thead>
                    <tbody>
                      {myPayments.map((p) => (
                        <tr key={p.id}>
                          <td className="small">
                            {new Date(p.created_at).toLocaleDateString("en-US")}
                          </td>
                          <td>{p.method === "ach" ? "Bank (ACH)" : p.method}</td>
                          <td>
                            <span
                              className={
                                "badge " +
                                (p.status === "succeeded"
                                  ? "ok"
                                  : p.status === "failed" ||
                                      p.status === "returned"
                                    ? "error"
                                    : "warn")
                              }
                            >
                              {p.status}
                            </span>
                          </td>
                          <td>{formatMoney(p.amount)}</td>
                          <td>{formatMoney(p.processing_fee)}</td>
                          <td className="small muted">{p.failure_reason ?? ""}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </>
              ) : null}

              {fixtureTestable.length > 0 ? (
                <div className="notice warn">
                  <strong>Fixture test panel</strong> (this install has no
                  Stripe keys, so these buttons stand in for Stripe&rsquo;s
                  webhooks — they drive the exact same state machine):
                  {fixtureTestable.map((p) => (
                    <div key={p.id} className="btn-row" style={{ marginTop: "0.5rem" }}>
                      <span className="small">
                        {formatMoney(p.amount)} · {p.status}:
                      </span>
                      {p.status !== "succeeded" ? (
                        <>
                          <form action={simulateBound}>
                            <input type="hidden" name="payment_id" value={p.id} />
                            <input type="hidden" name="outcome" value="succeeded" />
                            <button className="btn secondary" type="submit">
                              Succeed
                            </button>
                          </form>
                          <form action={simulateBound}>
                            <input type="hidden" name="payment_id" value={p.id} />
                            <input type="hidden" name="outcome" value="failed" />
                            <button className="btn secondary" type="submit">
                              Fail
                            </button>
                          </form>
                        </>
                      ) : (
                        <form action={simulateBound}>
                          <input type="hidden" name="payment_id" value={p.id} />
                          <input type="hidden" name="outcome" value="returned" />
                          <button className="btn secondary" type="submit">
                            Simulate bank return (ACH)
                          </button>
                        </form>
                      )}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
            <QuestionsCard
              associationId={associationId}
              owner={owner}
              unit={unit}
              askOpen={askOpen}
            />
            </Fragment>
          );
        }),
      )}

      {/* Below the pay card (Nick, Dec 20, 2026): balance and the Pay
          button are the first thing on this page; the home-screen
          shortcut belongs underneath them. Skipped on the receipt
          view, where the card already sits under the confirmation. */}
      {!sp.paid ? <AddToHomeScreen /> : null}

      {myOwners.length > 0 ? (
        <YourAssociation
          associationId={associationId}
          myUnitIds={myUnitIds}
          unitById={unitById}
        />
      ) : null}
    </>
  );
}
