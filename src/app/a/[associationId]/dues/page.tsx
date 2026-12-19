import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { formatMoney, toNumber } from "@/lib/format";
import type { Charge, DuesSchedule, Unit } from "@/lib/types";
import { createSchedule, generateCharges } from "./actions";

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
  const openTotal = charges
    .filter((c) => c.status === "open" || c.status === "partially_paid")
    .reduce((s, c) => s + toNumber(c.amount), 0);

  const createScheduleBound = createSchedule.bind(null, associationId);
  const generateBound = generateCharges.bind(null, associationId);

  return (
    <>
      <h1>Dues</h1>
      <p className="muted">
        Schedules say what each unit owes and how it splits between the
        operating and reserve funds. Generating charges posts them to the
        ledger — the same period can never be generated twice.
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
                <th>Cadence</th>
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
        <form action={createScheduleBound}>
          <div>
            <label>
              Name
              <input type="text" name="name" required placeholder="2027 monthly dues" />
            </label>
            <label>
              Cadence
              <select name="cadence" defaultValue="monthly">
                <option value="monthly">Monthly</option>
                <option value="quarterly">Quarterly</option>
              </select>
            </label>
            <label>
              Dues per unit
              <input type="text" name="amount_per_unit" inputMode="decimal" required placeholder="250.00" />
            </label>
            <label>
              Operating portion
              <input type="text" name="operating_portion" inputMode="decimal" required placeholder="190.00" />
            </label>
            <label>
              Reserve portion
              <input type="text" name="reserve_portion" inputMode="decimal" required placeholder="60.00" />
            </label>
            <label>
              Starts (effective from)
              <input name="effective_from" type="date" required />
            </label>
            <label>
              Late fee: grace days
              <input name="grace_days" type="number" min="0" defaultValue="10" />
            </label>
            <label>
              Late fee type
              <select name="fee_type" defaultValue="flat">
                <option value="flat">Flat amount</option>
                <option value="percent">Percent of balance</option>
              </select>
            </label>
            <label>
              Flat fee ($)
              <input type="text" name="fee_amount" inputMode="decimal" defaultValue="25.00" />
            </label>
            <label>
              Percent fee (%)
              <input type="text" name="fee_percent" inputMode="decimal" placeholder="10" />
            </label>
            <label>
              Fee cap ($, optional)
              <input type="text" name="cap_amount" inputMode="decimal" placeholder="No cap" />
            </label>
          </div>
          <div className="btn-row">
            <button className="btn" type="submit">
              Save schedule
            </button>
          </div>
          <p className="small muted">
            The split must add up to the dues amount — the database refuses
            anything else. The late-fee rule runs exactly as you set it;
            check it against your bylaws and state law before relying on it.
          </p>
        </form>
      </div>

      <div className="card">
        <h2>Generate charges</h2>
        <form action={generateBound}>
          <div>
            <label>
              Period (YYYY-MM or YYYY-Qn — blank = current period)
              <input type="text" name="period" placeholder="2027-01" />
            </label>
          </div>
          <div className="btn-row">
            <button className="btn" type="submit">
              Generate charges
            </button>
          </div>
          <p className="small muted">
            One charge per unit, split per the schedule in force, posted to
            the ledger. Running it again for the same period creates
            nothing — it is safe to click twice.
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
          <p className="muted">No charges yet — generate the first period above.</p>
        ) : (
          <>
            <p className="small muted">
              Open charges shown: {formatMoney(openTotal)} still owed across{" "}
              {charges.length} charge(s).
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
