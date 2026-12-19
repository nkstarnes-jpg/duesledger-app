import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { formatMoney, toNumber } from "@/lib/format";
import type {
  Charge,
  DuesSchedule,
  ReminderDraft,
  Unit,
  UnitAgeing,
} from "@/lib/types";
import {
  applyLateFees,
  createReminderDraft,
  setReminderDraftStatus,
  updateReminderDraft,
} from "./actions";

// Unit labels in the order a person reads them: 1, 2, 3, … 10, 11 —
// digit runs compare as numbers, everything else as text. (The ageing
// view's own ordering put units out of order — 1, 3, 2 — on the
// Dec 19 shakedown.)
function naturalUnitCompare(a: string, b: string): number {
  const chunks = (s: string) => s.match(/\d+|\D+/g) ?? [];
  const ac = chunks(a);
  const bc = chunks(b);
  for (let i = 0; i < Math.min(ac.length, bc.length); i++) {
    const x = ac[i];
    const y = bc[i];
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return ac.length - bc.length;
}

export default async function DelinquencyPage({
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

  const { data: ageingData } = await supabase
    .from("unit_ageing")
    .select(
      "association_id, unit_id, unit_label, total_balance, current_amount, days_1_30, days_31_60, days_61_90, days_over_90, total_outstanding, oldest_due_date",
    )
    .eq("association_id", associationId)
    .order("days_over_90", { ascending: false })
    .order("total_balance", { ascending: false });
  const ageing = ((ageingData ?? []) as unknown as UnitAgeing[])
    .filter(
      (a) => toNumber(a.total_balance) > 0 || toNumber(a.total_outstanding) > 0,
    )
    .sort((x, y) => naturalUnitCompare(x.unit_label, y.unit_label));

  const totals = ageing.reduce(
    (acc, a) => ({
      current: acc.current + toNumber(a.current_amount),
      d30: acc.d30 + toNumber(a.days_1_30),
      d60: acc.d60 + toNumber(a.days_31_60),
      d90: acc.d90 + toNumber(a.days_61_90),
      over90: acc.over90 + toNumber(a.days_over_90),
      outstanding: acc.outstanding + toNumber(a.total_outstanding),
      balance: acc.balance + toNumber(a.total_balance),
    }),
    { current: 0, d30: 0, d60: 0, d90: 0, over90: 0, outstanding: 0, balance: 0 },
  );

  const { data: unitsData } = await supabase
    .from("units")
    .select("id, unit_label")
    .eq("association_id", associationId)
    .order("unit_label", { ascending: true });
  const units = ((unitsData ?? []) as Pick<Unit, "id" | "unit_label">[]).sort(
    (x, y) => naturalUnitCompare(x.unit_label, y.unit_label),
  );
  const unitLabel = new Map(units.map((u) => [u.id, u.unit_label]));

  const { data: draftsData } = await supabase
    .from("reminder_drafts")
    .select(
      "id, association_id, unit_id, owner_id, kind, subject, body, status, sent_at, created_at",
    )
    .eq("association_id", associationId)
    .order("created_at", { ascending: false })
    .limit(25);
  const drafts = (draftsData ?? []) as unknown as ReminderDraft[];

  // Which units have a charge that could still take a late fee —
  // the same test the apply_late_fees RPC runs before it posts one:
  // past the schedule's grace period, money still owed, no late fee
  // posted yet, and the rule's fee works out to more than zero.
  const { data: openChargesData } = await supabase
    .from("charges")
    .select("id, unit_id, schedule_id, due_date, amount")
    .eq("association_id", associationId)
    .in("status", ["open", "partially_paid"]);
  const openCharges = (openChargesData ?? []) as unknown as Pick<
    Charge,
    "id" | "unit_id" | "schedule_id" | "due_date" | "amount"
  >[];

  const { data: schedulesData } = await supabase
    .from("dues_schedules")
    .select("id, late_fee_rule")
    .eq("association_id", associationId);
  const ruleBySchedule = new Map(
    (
      (schedulesData ?? []) as unknown as Pick<
        DuesSchedule,
        "id" | "late_fee_rule"
      >[]
    ).map((s) => [s.id, s.late_fee_rule ?? {}]),
  );

  const { data: feeEntriesData } = await supabase
    .from("ledger_entries")
    .select("source_id")
    .eq("association_id", associationId)
    .eq("source_type", "charge")
    .eq("entry_type", "late_fee");
  const feeAlreadyPosted = new Set(
    ((feeEntriesData ?? []) as unknown as { source_id: string }[]).map(
      (e) => e.source_id,
    ),
  );

  const openChargeIds = openCharges.map((c) => c.id);
  const { data: delinqAllocData } = await supabase
    .from("payment_allocations")
    .select("charge_id, amount, payments!inner(status)")
    .in(
      "charge_id",
      openChargeIds.length > 0
        ? openChargeIds
        : ["00000000-0000-0000-0000-000000000000"],
    );
  const paidByCharge = new Map<string, number>();
  for (const a of (delinqAllocData ?? []) as unknown as {
    charge_id: string;
    amount: number | string;
    payments: { status: string };
  }[]) {
    if (a.payments.status === "succeeded") {
      paidByCharge.set(
        a.charge_id,
        (paidByCharge.get(a.charge_id) ?? 0) + toNumber(a.amount),
      );
    }
  }

  const todayMs = new Date(
    `${new Date().toISOString().slice(0, 10)}T00:00:00Z`,
  ).getTime();
  const lateFeeEligibleByUnit = new Map<string, number>();
  for (const c of openCharges) {
    if (!c.schedule_id) continue;
    const rule = ruleBySchedule.get(c.schedule_id) ?? {};
    const graceDays = rule.grace_days ?? 0;
    const dueMs = new Date(`${c.due_date}T00:00:00Z`).getTime();
    if (todayMs <= dueMs + graceDays * 86_400_000) continue;
    if (feeAlreadyPosted.has(c.id)) continue;
    const outstanding =
      toNumber(c.amount) - (paidByCharge.get(c.id) ?? 0);
    if (outstanding <= 0) continue;
    let fee =
      rule.fee_type === "percent"
        ? Math.round(((outstanding * (rule.fee_percent ?? 0)) / 100) * 100) /
          100
        : (rule.fee_amount ?? 0);
    if (rule.cap_amount !== undefined && rule.cap_amount !== null) {
      fee = Math.min(fee, rule.cap_amount);
    }
    if (fee <= 0) continue;
    lateFeeEligibleByUnit.set(
      c.unit_id,
      (lateFeeEligibleByUnit.get(c.unit_id) ?? 0) + 1,
    );
  }

  const lateFeesBound = applyLateFees.bind(null, associationId);
  const createDraftBound = createReminderDraft.bind(null, associationId);
  const updateDraftBound = updateReminderDraft.bind(null, associationId);
  const setStatusBound = setReminderDraftStatus.bind(null, associationId);

  return (
    <>
      <h1>Who&rsquo;s behind</h1>
      <p className="muted">
        Who owes what, how old it is, and the gentle tools for following
        up: late fees exactly as your schedule&rsquo;s rule sets them, and
        reminder drafts you review and send yourself.
      </p>
      <div className="notice warn">
        <strong>What DuesLedger will never do:</strong> it does not write
        or send lien notices, collections letters, or anything that
        threatens legal action, and it never files anything. Those steps
        — if your board ever takes them — belong to the board and its
        attorney, outside this app. Reminder drafts here are friendly
        payment reminders with amounts and dates, nothing more.
      </div>
      {error ? <div className="notice error">{error}</div> : null}
      {notice ? <div className="notice info">{notice}</div> : null}

      <div className="card">
        <h2>Ageing</h2>
        {ageing.length === 0 ? (
          <p className="muted">
            Nobody owes anything right now. (Balances include late fees;
            outstanding is unpaid charges only.)
          </p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Unit</th>
                <th>Current</th>
                <th>1–30 days</th>
                <th>31–60</th>
                <th>61–90</th>
                <th>90+</th>
                <th>Charges owed</th>
                <th>Balance incl. fees</th>
                <th>Oldest due</th>
              </tr>
            </thead>
            <tbody>
              {ageing.map((a) => {
                const eligibleFees =
                  lateFeeEligibleByUnit.get(a.unit_id) ?? 0;
                return (
                <tr key={a.unit_id}>
                  <td>
                    {a.unit_label}
                    {eligibleFees > 0 ? (
                      <>
                        <br />
                        <span className="small muted">
                          {eligibleFees === 1
                            ? "This charge is past its grace period — the button below can apply its late fee (it applies to every charge that&rsquo;s due one)."
                            : "These charges are past their grace period — the button below can apply their late fees (it applies to every charge that&rsquo;s due one)."}
                        </span>
                      </>
                    ) : null}
                  </td>
                  <td>{formatMoney(a.current_amount)}</td>
                  <td>{formatMoney(a.days_1_30)}</td>
                  <td>{formatMoney(a.days_31_60)}</td>
                  <td>{formatMoney(a.days_61_90)}</td>
                  <td>{formatMoney(a.days_over_90)}</td>
                  <td>{formatMoney(a.total_outstanding)}</td>
                  <td>{formatMoney(a.total_balance)}</td>
                  <td className="small">{a.oldest_due_date ?? "—"}</td>
                </tr>
                );
              })}
              <tr>
                <td>
                  <strong>Total</strong>
                </td>
                <td>
                  <strong>{formatMoney(totals.current)}</strong>
                </td>
                <td>
                  <strong>{formatMoney(totals.d30)}</strong>
                </td>
                <td>
                  <strong>{formatMoney(totals.d60)}</strong>
                </td>
                <td>
                  <strong>{formatMoney(totals.d90)}</strong>
                </td>
                <td>
                  <strong>{formatMoney(totals.over90)}</strong>
                </td>
                <td>
                  <strong>{formatMoney(totals.outstanding)}</strong>
                </td>
                <td>
                  <strong>{formatMoney(totals.balance)}</strong>
                </td>
                <td></td>
              </tr>
            </tbody>
          </table>
        )}
        <form action={lateFeesBound}>
          <div className="btn-row">
            <button className="btn" type="submit">
              Apply late fees per the schedule rule
            </button>
          </div>
          <p className="small muted">
            Fees post to the operating fund and onto the unit&rsquo;s balance.
            A charge can only ever receive one late fee, so running this
            twice is safe.
          </p>
        </form>
      </div>

      <div className="card">
        <h2>New reminder draft</h2>
        <form action={createDraftBound}>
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
            Kind
            <select name="kind" defaultValue="payment_reminder">
              <option value="payment_reminder">Payment reminder</option>
              <option value="late_fee_notice">Late fee notice</option>
            </select>
          </label>
          <div className="btn-row">
            <button className="btn" type="submit">
              Create draft
            </button>
          </div>
          <p className="small muted">
            The draft is written from the unit&rsquo;s real balance. You review
            and edit it, send it from your own email, and mark it sent
            here. Nothing is ever sent automatically.
          </p>
        </form>
      </div>

      <div className="card">
        <h2>Reminder drafts</h2>
        {drafts.length === 0 ? (
          <p className="muted">No drafts yet.</p>
        ) : (
          drafts.map((d) => (
            <div
              key={d.id}
              style={{
                borderTop: "1px solid var(--line)",
                padding: "0.75rem 0",
              }}
            >
              <p style={{ margin: "0 0 0.25rem" }}>
                <strong>{unitLabel.get(d.unit_id) ?? "Unit"}</strong>{" "}
                <span className="badge">{d.kind.replace("_", " ")}</span>{" "}
                <span className="badge">{d.status}</span>
                <span className="small muted">
                  {" "}
                  · {new Date(d.created_at).toLocaleDateString("en-US")}
                  {d.sent_at
                    ? ` · sent ${new Date(d.sent_at).toLocaleDateString("en-US")}`
                    : ""}
                </span>
              </p>
              {d.status === "draft" ? (
                <>
                  <form action={updateDraftBound}>
                    <input type="hidden" name="draft_id" value={d.id} />
                    <label>
                      Subject
                      <input type="text" name="subject" defaultValue={d.subject} />
                    </label>
                    <label>
                      Body
                      <textarea name="body" rows={9} defaultValue={d.body} />
                    </label>
                    <div className="btn-row">
                      <button className="btn secondary" type="submit">
                        Save edits
                      </button>
                    </div>
                  </form>
                  <div className="btn-row">
                    <form action={setStatusBound}>
                      <input type="hidden" name="draft_id" value={d.id} />
                      <input type="hidden" name="status" value="sent" />
                      <button className="btn" type="submit">
                        I sent it — mark sent
                      </button>
                    </form>
                    <form action={setStatusBound}>
                      <input type="hidden" name="draft_id" value={d.id} />
                      <input type="hidden" name="status" value="discarded" />
                      <button className="btn danger" type="submit">
                        Discard
                      </button>
                    </form>
                  </div>
                </>
              ) : (
                <>
                  <p style={{ margin: "0.25rem 0" }}>
                    <strong>{d.subject}</strong>
                  </p>
                  <pre
                    className="small"
                    style={{ whiteSpace: "pre-wrap", margin: 0 }}
                  >
                    {d.body}
                  </pre>
                </>
              )}
            </div>
          ))
        )}
      </div>
    </>
  );
}
