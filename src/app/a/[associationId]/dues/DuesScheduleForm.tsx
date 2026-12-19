"use client";

import { useState } from "react";

/**
 * The dues form, kept to three money boxes up front: dues per unit,
 * the operating part, and the reserve part (the two parts must add up
 * to the dues — the server checks). The late fee starts as one plain
 * line — "Late fee for a new schedule: $25.00 after 10 days" — and
 * the Edit button reveals the full set of late-fee fields, prefilled
 * with those same defaults. This form only ever creates a new
 * schedule, so the line says so — it is never an existing
 * schedule's saved rule. Whichever way the form is submitted,
 * the field names are exactly the ones createSchedule has always
 * read.
 */
export default function DuesScheduleForm({
  action,
  submitLabel = "Save schedule",
}: {
  action: (formData: FormData) => void | Promise<void>;
  submitLabel?: string;
}) {
  const [editingLateFee, setEditingLateFee] = useState(false);
  const today = new Date().toISOString().slice(0, 10);
  const defaultName = `${new Date().getFullYear()} dues`;

  return (
    <form action={action}>
      <div>
        <label>
          Dues per unit
          <input
            type="text"
            name="amount_per_unit"
            inputMode="decimal"
            required
            placeholder="250.00"
          />
        </label>
        <label>
          Operating portion
          <input
            type="text"
            name="operating_portion"
            inputMode="decimal"
            required
            placeholder="190.00"
          />
        </label>
        <label>
          Reserve portion
          <input
            type="text"
            name="reserve_portion"
            inputMode="decimal"
            required
            placeholder="60.00"
          />
        </label>
        <label>
          How often
          <select name="cadence" defaultValue="monthly">
            <option value="monthly">Monthly</option>
            <option value="quarterly">Quarterly</option>
          </select>
        </label>
        <label>
          Starts
          <input name="effective_from" type="date" required defaultValue={today} />
        </label>
        <label>
          Schedule name
          <input type="text" name="name" required defaultValue={defaultName} />
        </label>
      </div>

      {editingLateFee ? (
        <div>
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
            <input
              type="text"
              name="fee_amount"
              inputMode="decimal"
              defaultValue="25.00"
            />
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
      ) : (
        <>
          <input type="hidden" name="grace_days" value="10" />
          <input type="hidden" name="fee_type" value="flat" />
          <input type="hidden" name="fee_amount" value="25.00" />
          <p style={{ margin: "0.75rem 0" }}>
            Late fee for a new schedule: <strong>$25.00 after 10 days</strong>{" "}
            <button
              type="button"
              className="btn secondary"
              onClick={() => setEditingLateFee(true)}
            >
              Edit
            </button>
          </p>
        </>
      )}

      <div className="btn-row">
        <button className="btn" type="submit">
          {submitLabel}
        </button>
      </div>
      <p className="small muted">
        The two portions must add up to the dues amount — the books
        refuse anything else. The late fee runs exactly as shown here;
        check it against your bylaws and state law before relying on it.
      </p>
    </form>
  );
}
