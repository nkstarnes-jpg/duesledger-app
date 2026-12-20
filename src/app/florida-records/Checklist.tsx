"use client";

import { useState } from "react";

// The 18 records Florida law names, as a tap-through checklist.
// Nothing is saved or sent anywhere — the count lives on this page
// only, so a board member can run the audit in two minutes and see
// the gap with their own eyes.

export interface RecordItem {
  title: string;
  detail: string;
}

export default function Checklist({ items }: { items: RecordItem[] }) {
  const [checked, setChecked] = useState<boolean[]>(
    () => items.map(() => false),
  );
  const done = checked.filter(Boolean).length;

  return (
    <div>
      <p className="lp-section-lede">
        <strong>
          {done} of {items.length} posted
        </strong>
        {done === items.length
          ? " — every record on the list is up. Well done."
          : done === 0
            ? " — tap each record your owners can open online today."
            : ` — ${items.length - done} to go.`}
      </p>
      <div className="lp-grid lp-grid-2">
        {items.map((item, i) => (
          <label
            key={item.title}
            className="lp-tile"
            style={{ cursor: "pointer", display: "block" }}
          >
            <span style={{ display: "flex", gap: "0.6rem", alignItems: "flex-start" }}>
              <input
                type="checkbox"
                checked={checked[i]}
                onChange={() =>
                  setChecked((prev) =>
                    prev.map((v, j) => (j === i ? !v : v)),
                  )
                }
                style={{ width: "1.3rem", height: "1.3rem", marginTop: "0.15rem" }}
              />
              <span>
                <strong>{item.title}</strong>
                <br />
                <span className="muted small">{item.detail}</span>
              </span>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}
