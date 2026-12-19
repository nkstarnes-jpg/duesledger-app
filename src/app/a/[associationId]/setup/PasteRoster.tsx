"use client";

import { useMemo, useState, useTransition } from "react";
import { parseRosterCsv } from "@/lib/csv";
import { stageBatch } from "../import/actions";

/**
 * Step 2's paste-a-list box. One line per unit:
 *
 *   Unit, Owner name, Email
 *
 * The lines are turned into the same CSV the roster import reads and
 * staged through the exact same stageBatch action — so the list gets
 * the import's review screen and the treasurer's sign-off before a
 * single unit lands on the roster. Nothing is saved from this box
 * directly.
 */
function toCsv(lines: string): string {
  const esc = (field: string) =>
    /[",]/.test(field) ? `"${field.replace(/"/g, '""')}"` : field;
  const rows = lines
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.split(",").map((f) => esc(f.trim())).join(","));
  return ["unit,owner_name,email", ...rows].join("\n");
}

export default function PasteRoster({ associationId }: { associationId: string }) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const csvText = useMemo(() => (text.trim() ? toCsv(text) : null), [text]);
  const parsed = useMemo(
    () => (csvText ? parseRosterCsv(csvText) : null),
    [csvText],
  );
  const errorRows = parsed?.rows.filter((r) => r.errors.length > 0) ?? [];

  function onStage() {
    if (!csvText) return;
    setError(null);
    startTransition(async () => {
      const result = await stageBatch(associationId, "Pasted list", csvText);
      if (result?.error) setError(result.error);
      // On success stageBatch sends you to the review screen.
    });
  }

  return (
    <div>
      <label>
        Paste your list — one line per unit: unit, owner name, email
        <textarea
          rows={8}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={"1, Jane Doe, jane@example.com\n2, John Smith, john@example.com\n3, Mary Lee, mary@example.com"}
          style={{ width: "100%", fontFamily: "inherit" }}
        />
      </label>
      {error ? <div className="notice error">{error}</div> : null}
      {parsed && parsed.rows.length > 0 ? (
        <>
          <p>
            <span className="badge ok">
              {parsed.rows.length} unit{parsed.rows.length === 1 ? "" : "s"} read
            </span>{" "}
            {errorRows.length > 0 ? (
              <span className="badge error">
                {errorRows.length} with problems
              </span>
            ) : (
              <span className="badge ok">no problems</span>
            )}
          </p>
          {errorRows.length > 0 ? (
            <ul className="problem-list">
              {errorRows.slice(0, 5).map((r) => (
                <li key={r.rowNumber} style={{ color: "var(--error-ink)" }}>
                  Line {r.rowNumber}: {r.errors.join(" ")}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="btn-row">
            <button
              className="btn"
              onClick={onStage}
              disabled={pending || errorRows.length > 0}
            >
              {pending ? "Saving…" : "Check this list →"}
            </button>
          </div>
          <p className="small muted">
            Nothing is saved yet. Next you&rsquo;ll see the whole list,
            check it, and confirm it&rsquo;s right — only then are the
            units added.
          </p>
        </>
      ) : (
        <p className="small muted">
          Email is optional — leave it off and add it later — but an
          owner with no email can&rsquo;t pay online or get reminders.
        </p>
      )}
    </div>
  );
}
