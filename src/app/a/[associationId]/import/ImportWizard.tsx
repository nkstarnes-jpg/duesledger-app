"use client";

import { useMemo, useState, useTransition } from "react";
import { parseRosterCsv, type ParsedRosterRow } from "@/lib/csv";
import { formatMoney } from "@/lib/format";
import { stageBatch } from "./actions";

export default function ImportWizard({
  associationId,
}: {
  associationId: string;
}) {
  const [fileName, setFileName] = useState<string>("");
  const [csvText, setCsvText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const parsed = useMemo(
    () => (csvText ? parseRosterCsv(csvText) : null),
    [csvText],
  );

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    setFileName(file.name);
    setCsvText(await file.text());
  }

  function onStage() {
    if (!csvText) return;
    setError(null);
    startTransition(async () => {
      const result = await stageBatch(associationId, fileName, csvText);
      if (result?.error) setError(result.error);
      // On success stageBatch redirects to the batch review page.
    });
  }

  const errorRows = parsed?.rows.filter((r) => r.errors.length > 0) ?? [];
  const warningRows = parsed?.rows.filter((r) => r.warnings.length > 0) ?? [];

  return (
    <div className="card">
      <h2>Upload a roster spreadsheet (CSV)</h2>
      <p className="muted">
        Export your spreadsheet as CSV with a header row. Expected columns:{" "}
        <code>unit</code>, <code>owner_name</code>, <code>email</code>,{" "}
        <code>phone</code>, <code>mailing_address</code>,{" "}
        <code>opening_balance</code>. Nothing is written to the books from
        this screen — the file is staged, you review every row, and the
        treasurer signs off before a single balance is posted.
      </p>
      <input type="file" accept=".csv,text/csv" onChange={onFile} />

      {error ? <div className="notice error" style={{ marginTop: "1rem" }}>{error}</div> : null}
      {parsed && parsed.fileErrors.length > 0 ? (
        <div className="notice error" style={{ marginTop: "1rem" }}>
          {parsed.fileErrors.map((e) => (
            <div key={e}>{e}</div>
          ))}
        </div>
      ) : null}

      {parsed && parsed.rows.length > 0 ? (
        <>
          <p>
            <span className="badge ok">{parsed.rows.length} rows read</span>{" "}
            {errorRows.length > 0 ? (
              <span className="badge error">{errorRows.length} with errors</span>
            ) : (
              <span className="badge ok">no errors</span>
            )}{" "}
            {warningRows.length > 0 ? (
              <span className="badge warn">
                {warningRows.length} with warnings
              </span>
            ) : null}
          </p>
          <PreviewTable rows={parsed.rows} />
          <div className="btn-row">
            <button className="btn" onClick={onStage} disabled={pending}>
              {pending
                ? "Staging…"
                : "Stage this batch for treasurer review →"}
            </button>
          </div>
          <p className="small muted">
            Staging saves the rows in a holding area only. Units, owners, and
            opening balances are created at the commit step — after sign-off.
          </p>
        </>
      ) : null}
    </div>
  );
}

function PreviewTable({ rows }: { rows: ParsedRosterRow[] }) {
  return (
    <div style={{ overflowX: "auto" }}>
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Unit</th>
            <th>Owner</th>
            <th>Email</th>
            <th>Opening balance</th>
            <th>Problems</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr
              key={r.rowNumber}
              className={
                r.errors.length > 0
                  ? "row-error"
                  : r.warnings.length > 0
                    ? "row-warning"
                    : undefined
              }
            >
              <td>{r.rowNumber}</td>
              <td>{r.unitLabel ?? "—"}</td>
              <td>{r.ownerName ?? "—"}</td>
              <td>{r.email ?? "—"}</td>
              <td>
                {r.openingBalance !== null
                  ? formatMoney(r.openingBalance)
                  : "—"}
              </td>
              <td>
                {r.errors.length === 0 && r.warnings.length === 0 ? (
                  <span className="badge ok">ok</span>
                ) : (
                  <ul className="problem-list">
                    {r.errors.map((e) => (
                      <li key={e} style={{ color: "var(--error-ink)" }}>
                        {e}
                      </li>
                    ))}
                    {r.warnings.map((w) => (
                      <li key={w}>{w}</li>
                    ))}
                  </ul>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
