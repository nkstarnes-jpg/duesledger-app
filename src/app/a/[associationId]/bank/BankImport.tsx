"use client";

import { useState } from "react";
import { parseBankCsv, type ParsedBankLine } from "@/lib/csv";
import { formatMoney } from "@/lib/format";

/**
 * Statement import: parse the bank's CSV in the browser, preview every
 * line with its errors, and only then hand the clean lines to the
 * import RPC (which re-validates server-side, all-or-nothing).
 */
export default function BankImport({
  importAction,
}: {
  importAction: (formData: FormData) => Promise<void>;
}) {
  const [fileName, setFileName] = useState<string>("");
  const [rows, setRows] = useState<ParsedBankLine[] | null>(null);
  const [fileErrors, setFileErrors] = useState<string[]>([]);

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const parsed = parseBankCsv(text);
    setFileName(file.name);
    setRows(parsed.rows);
    setFileErrors(parsed.fileErrors);
  }

  const badRows = rows?.filter((r) => r.errors.length > 0) ?? [];
  const goodRows = rows?.filter((r) => r.errors.length === 0) ?? [];
  const linesJson = JSON.stringify(
    goodRows.map((r) => ({
      posted_date: r.postedDate,
      description: r.description,
      amount: r.amount,
      external_ref: r.externalRef,
    })),
  );

  return (
    <>
      <label>
        Statement CSV (from the bank)
        <input type="file" accept=".csv,text/csv" onChange={onFile} />
      </label>
      <p className="muted small">
        Columns named Date / Description / Amount work, and so do
        separate Debit / Credit columns. Amounts are read the way the
        bank prints them: money in is positive.
      </p>

      {fileErrors.length > 0 ? (
        <div className="notice error">{fileErrors.join(" ")}</div>
      ) : null}

      {rows !== null ? (
        <>
          <table>
            <thead>
              <tr>
                <th>#</th>
                <th>Date</th>
                <th>Description</th>
                <th>Amount</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr
                  key={r.rowNumber}
                  className={r.errors.length ? "row-error" : undefined}
                >
                  <td>{r.rowNumber}</td>
                  <td>{r.postedDate ?? "—"}</td>
                  <td>{r.description ?? "—"}</td>
                  <td>
                    {r.amount !== null ? formatMoney(r.amount) : "—"}
                  </td>
                  <td>
                    {r.errors.length ? (
                      <ul className="problem-list">
                        {r.errors.map((err) => (
                          <li key={err}>{err}</li>
                        ))}
                      </ul>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {badRows.length > 0 ? (
            <div className="notice error">
              {badRows.length} line(s) have problems. Fix the file and
              choose it again — imports are all-or-nothing, so nothing is
              half-imported.
            </div>
          ) : (
            <form action={importAction}>
              <input type="hidden" name="lines_json" value={linesJson} />
              <input type="hidden" name="file_name" value={fileName} />
              <div className="btn-row">
                <button className="btn" type="submit">
                  Import {goodRows.length} line(s)
                </button>
              </div>
            </form>
          )}
        </>
      ) : null}
    </>
  );
}
