import type { ExportPayload } from "@/lib/types";
import { buildZip, type ZipEntry } from "@/lib/zip";

// Turn a frozen full-export payload (generate_full_export) into the
// handover ZIP: one CSV per section, plus a plain-text summary the
// incoming treasurer can read without opening a spreadsheet. The
// summary doubles as the printable handout (print it to PDF from any
// viewer) until a rendered-PDF packet exists for exports the way it
// does for treasurer packets.

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text =
    typeof value === "object" ? JSON.stringify(value) : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) return "";
  const columns: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!columns.includes(key)) columns.push(key);
    }
  }
  const lines = [columns.join(",")];
  for (const row of rows) {
    lines.push(columns.map((c) => csvCell(row[c])).join(","));
  }
  return lines.join("\n") + "\n";
}

export function exportPayloadToZip(payload: ExportPayload): Uint8Array {
  const assoc = payload.association ?? {};
  const name = String(
    (assoc as { display_name?: string }).display_name ?? "association",
  );
  const entries: ZipEntry[] = [];

  // Exports frozen before the questions build (migration 27) carry
  // no Q&A sections; a missing section exports as an empty file so a
  // re-downloaded old export has the same shape as a fresh one.
  const ownerQuestions = payload.owner_questions ?? [];
  const boardQuestions = payload.board_questions ?? [];
  const boardQuestionAnswers = payload.board_question_answers ?? [];

  const summary = [
    `DuesLedger export — ${name}`,
    `Scope: ${payload.export.scope}`,
    `Generated: ${payload.export.generated_at}`,
    "",
    "Funds:",
    ...payload.funds.map(
      (f) => `  ${f.name}: $${Number(f.balance).toFixed(2)}`,
    ),
    "",
    `Units: ${payload.units.length}`,
    `Owners: ${payload.owners.length}`,
    `Ledger entries: ${payload.ledger_entries.length}`,
    `Charges: ${payload.charges.length}`,
    `Payments: ${payload.payments.length}`,
    `Documents on file: ${payload.documents.length}`,
    `Compliance deadlines: ${payload.deadlines.length}`,
    `Questions owners asked the board: ${ownerQuestions.length}`,
    `Questions the board asked owners: ${boardQuestions.length}`,
    `Answers to board questions: ${boardQuestionAnswers.length}`,
    "",
    "This export was generated from the association's live books and",
    "frozen at generation time. The ledger CSV is the complete books:",
    "every balance in this file is the sum of its entries.",
  ].join("\n");
  entries.push({ name: "summary.txt", content: summary });

  const sections: Array<[string, Array<Record<string, unknown>>]> = [
    ["units.csv", payload.units],
    ["owners.csv", payload.owners],
    [
      "funds.csv",
      payload.funds as unknown as Array<Record<string, unknown>>,
    ],
    ["dues_schedules.csv", payload.dues_schedules],
    ["charges.csv", payload.charges],
    ["payments.csv", payload.payments],
    ["ledger_entries.csv", payload.ledger_entries],
    ["documents.csv", payload.documents],
    ["deadlines.csv", payload.deadlines],
    [
      "board.csv",
      payload.board as unknown as Array<Record<string, unknown>>,
    ],
    ["owner_questions.csv", ownerQuestions],
    ["board_questions.csv", boardQuestions],
    ["board_question_answers.csv", boardQuestionAnswers],
  ];
  for (const [fileName, rows] of sections) {
    entries.push({ name: fileName, content: toCsv(rows) });
  }

  return buildZip(entries);
}
