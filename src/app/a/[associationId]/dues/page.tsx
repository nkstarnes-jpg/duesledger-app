import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { ensureCurrentPeriodCharges, getChargeBalances } from "@/lib/charges";
import { formatMoney } from "@/lib/format";
import type { Charge, DuesSchedule, Unit } from "@/lib/types";
import Link from "next/link";
import { createSchedule, generateCharges } from "./actions";
import DuesScheduleForm from "./DuesScheduleForm";

export default async function DuesPage({
  params,
  searchParams,
}: {
  params: Promise<{ associationId: string }>;
  searchParams: Promise<{ error?: string; notice?: string; period?: string }>;
}) {
  const { associationId } = await params;
  const { error, notice, period } = await searchParams;

  const board = await getBoardMembership(associationId);
  if (!board) notFound();

  // Charges post themselves: if this period has no charges yet, post
  // them now (the same idempotent generation the old button ran).
  await ensureCurrentPeriodCharges(associationId);

  const supabase = await createClient();

  const { data: schedulesData } = await supabase
    .from("dues_schedules")
    .select(
      "id, association_id, name, amount_per_unit, cadence, operating_portion, reserve_portion, effective_from, effective_to, special_assessment, late_fee_rule, created_at",
    )
    .eq("association_id", associationId)
    .order("effective_from", { ascending: false });
  const schedules = (schedulesData ?? []) as unknown as DuesSchedule[];

  let chargesQuery = supabase
    .from("charges")
    .select(
      "id, association_id, unit_id, schedule_id, period, due_date, amount, operating_portion, reserve_portion, status, created_at",
    )
    .eq("association_id", associationId)
    .order("period", { ascending: false })
    .order("due_date", { ascending: true })
    .limit(200);
  if (period) chargesQuery = chargesQuery.eq("period", period);
  const { data: chargesData } = await chargesQuery;
  const charges = (chargesData ?? []) as unknown as Charge[];

  const { data: unitsData } = await supabase
    .from("units")
    .select("id, unit_label")
    .eq("association_id", associationId);
  const unitLabel = new Map(
    ((unitsData ?? []) as Pick<Unit, "id" | "unit_label">[]).map((u) => [
      u.id,
      u.unit_label,
    ]),
  );

  const periods = [...new Set(charges.map((c) => c.period))];
  // The headline is the truth, not the sticker prices: each charge's
  // balance is its amount plus its late fees minus the payments
  // applied to it (the shared computation in lib/charges), and only
  // charges that still owe something count.
  const chargeBalances = await getChargeBalances(supabase, charges);
  const owedCharges = charges.filter(
    (c) => (chargeBalances.get(c.id)?.balance ?? 0) > 0,
  );
  const openTotal = owedCharges.reduce(
    (s, c) => s + (chargeBalances.get(c.id)?.balance ?? 0),
    0,
  );
  const openFees = owedCharges.reduce(
    (s, c) => s + (chargeBalances.get(c.id)?.fees ?? 0),
    0,
  );

  const createScheduleBound = createSchedule.bind(null, associationId);
  const generateBound = generateCharges.bind(null, associationId);

  return (
    <>
      <h1>Dues</h1>
      <p className="muted">
        A schedule says what each unit owes and how it splits between
        the operating and reserve funds. Charges for the current month
        post themselves the first time you open this page or Home —
        there is nothing to remember to click.
      </p>
      {error ? <div className="notice error">{error}</div> : null}
      {notice ? <div className="notice info">{notice}</div> : null}

      <div className="card">
        <h2>Dues schedules</h2>
        {schedules.length === 0 ? (
          <p className="muted">
            No schedule yet. Add the first one below — for most small
            associations it is a single monthly amount with an
            operating/reserve split from the budget.
          </p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Amount / unit</th>
                <th>How often</th>
                <th>Operating</th>
                <th>Reserve</th>
                <th>From</th>
                <th>To</th>
                <th>Late fee</th>
              </tr>
            </thead>
            <tbody>
              {schedules.map((s) => (
                <tr key={s.id}>
                  <td>
                    {s.name}
                    {s.special_assessment ? " (special assessment)" : ""}
                  </td>
                  <td>{formatMoney(s.amount_per_unit)}</td>
                  <td>{s.cadence}</td>
                  <td>{formatMoney(s.operating_portion)}</td>
                  <td>{formatMoney(s.reserve_portion)}</td>
                  <td>{s.effective_from}</td>
                  <td>{s.effective_to ?? "—"}</td>
                  <td className="small muted">
                    {s.late_fee_rule?.fee_type === "percent"
                      ? `${s.late_fee_rule.fee_percent ?? 0}% after ${s.late_fee_rule.grace_days ?? 0} days`
                      : `${formatMoney(s.late_fee_rule?.fee_amount ?? 0)} after ${s.late_fee_rule?.grace_days ?? 0} days`}
                    {s.late_fee_rule?.cap_amount
                      ? `, capped at ${formatMoney(s.late_fee_rule.cap_amount)}`
                      : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <h3>Add a schedule</h3>
        <DuesScheduleForm action={createScheduleBound} />
      </div>

      <div className="card">
        <h2>Owners without email</h2>
        <p className="muted">
          Some owners don&rsquo;t use email — reminders can&rsquo;t reach
          them. Flag them <strong>“No email — paper only”</strong> on the
          People page, and their statements print here in one batch,
          ready for envelopes.
        </p>
        <div className="btn-row">
          <Link className="btn secondary" href={`/a/${associationId}/print-pack`}>
            Print pack for owners without email
          </Link>
        </div>
      </div>

      <div className="card">
        <h2>Post charges for a past month</h2>
        <p className="muted small">
          This month&rsquo;s charges post themselves. Use this only to
          fill in a month that was missed — for example, a month before
          the schedule existed.
        </p>
        <form action={generateBound}>
          <div>
            <label>
              Month (YYYY-MM) or quarter (YYYY-Qn)
              <input type="text" name="period" placeholder="2027-01" required />
            </label>
          </div>
          <div className="btn-row">
            <button className="btn secondary" type="submit">
              Post charges for that month
            </button>
          </div>
          <p className="small muted">
            One charge per unit, split per the schedule in force, posted
            to the ledger. A month that already has charges gains
            nothing — nobody is ever charged twice for the same month.
          </p>
        </form>
      </div>

      <div className="card">
        <h2>Charges{period ? ` — ${period}` : ""}</h2>
        {periods.length > 1 ? (
          <p className="small muted">
            Periods:{" "}
            {periods.map((p) => (
              <a key={p} href={`/a/${associationId}/dues?period=${p}`} style={{ marginRight: "0.5rem" }}>
                {p}
              </a>
            ))}
            <a href={`/a/${associationId}/dues`}>all</a>
          </p>
        ) : null}
        {charges.length === 0 ? (
          <p className="muted">No charges yet.</p>
        ) : (
          <>
            <p className="small muted">
              {formatMoney(openTotal)} still owed across {owedCharges.length}{" "}
              charge{owedCharges.length === 1 ? "" : "s"} (late fees
              included, payments counted).
              {openFees > 0
                ? ` Late fees of ${formatMoney(openFees)} have been added to these charges — the table below shows each charge at its dues amount.`
                : ""}
            </p>
            <table>
              <thead>
                <tr>
                  <th>Unit</th>
                  <th>Period</th>
                  <th>Due</th>
                  <th>Amount</th>
                  <th>Operating</th>
                  <th>Reserve</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {charges.map((c) => (
                  <tr key={c.id}>
                    <td>{unitLabel.get(c.unit_id) ?? "—"}</td>
                    <td>{c.period}</td>
                    <td>{c.due_date}</td>
                    <td>{formatMoney(c.amount)}</td>
                    <td>{formatMoney(c.operating_portion)}</td>
                    <td>{formatMoney(c.reserve_portion)}</td>
                    <td>
                      <span
                        className={
                          "badge " +
                          (c.status === "paid"
                            ? "ok"
                            : c.status === "open"
                              ? "warn"
                              : "")
                        }
                      >
                        {c.status.replace("_", " ")}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
    </>
  );
}
