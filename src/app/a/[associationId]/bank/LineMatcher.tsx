"use client";

import { useState } from "react";
import { formatMoney } from "@/lib/format";

export interface MatchCandidate {
  id: string;
  kind: "payment" | "entry";
  label: string;
  /** Signed contribution toward the line: payments positive (net of
   *  fee), expenses negative — the same amounts the matcher sums. */
  amount: number;
}

/**
 * Batch matching for one statement line (migration 25): tick the
 * payments (or expenses) that together make up this line — a bundled
 * deposit of ten checks is the normal case — watch the running total,
 * and save. A partial save is fine: the line then shows as partly
 * matched until the rest is explained. Existing matches are listed
 * above this form by the page, each with its own Remove.
 */
export default function LineMatcher({
  lineId,
  lineAmount,
  alreadyMatched,
  candidates,
  addAction,
}: {
  lineId: string;
  lineAmount: number;
  alreadyMatched: number;
  candidates: MatchCandidate[];
  addAction: (formData: FormData) => Promise<void>;
}) {
  const [picked, setPicked] = useState<Set<string>>(new Set());

  const moneyIn = lineAmount > 0;
  const remaining = lineAmount - alreadyMatched;
  const selected = candidates
    .filter((c) => picked.has(c.id))
    .reduce((s, c) => s + c.amount, 0);
  const over = Math.abs(selected) - Math.abs(remaining) > 0.001;
  const exact =
    picked.size > 0 && Math.abs(Math.abs(selected) - Math.abs(remaining)) <= 0.001;

  function toggle(id: string, on: boolean) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  return (
    <details>
      <summary>{moneyIn ? "Match payments" : "Match expenses"}</summary>
      {candidates.length === 0 ? (
        <p className="small muted">
          Nothing unmatched left to pick from. If this line is not in
          the books at all, set it aside with a note instead.
        </p>
      ) : (
        <form action={addAction}>
          <input type="hidden" name="line_id" value={lineId} />
          {candidates.map((c) => (
            <label key={c.id} style={{ fontWeight: 400 }}>
              <input
                type="checkbox"
                name={c.kind === "payment" ? "payment_id" : "entry_id"}
                value={c.id}
                checked={picked.has(c.id)}
                onChange={(e) => toggle(c.id, e.target.checked)}
                style={{ width: "auto", marginRight: "0.5rem" }}
              />
              {c.label}
            </label>
          ))}
          <p className="small">
            Selected {formatMoney(Math.abs(selected))} of{" "}
            {formatMoney(Math.abs(remaining))} still to explain
            {exact ? " — that covers the line." : ""}
            {over
              ? " — that is more than the line, so check the ticks before saving."
              : ""}
          </p>
          <div className="btn-row">
            <button
              className="btn secondary"
              type="submit"
              disabled={picked.size === 0}
            >
              Save matches
            </button>
          </div>
          <p className="small muted">
            You can save a part-match and come back for the rest — the
            line shows as partly matched until the ticks add up to the
            line amount.
          </p>
        </form>
      )}
    </details>
  );
}
