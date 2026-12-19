import Papa from "papaparse";

// Roster CSV import: parse + validate in the browser so the treasurer sees
// the exact preview (with per-row errors and warnings) before anything is
// staged. The same rules are re-checked server-side before the batch is
// saved, and the commit RPC refuses batches with error rows — the browser
// check is for speed, not for trust.

export interface ParsedRosterRow {
  rowNumber: number; // 1-based data row (header excluded)
  unitLabel: string | null;
  ownerName: string | null;
  email: string | null;
  phone: string | null;
  mailingAddress: string | null;
  openingBalance: number | null;
  raw: Record<string, string>;
  errors: string[];
  warnings: string[];
}

const HEADER_ALIASES: Record<string, string[]> = {
  unitLabel: ["unit", "unit_label", "unit label", "unit #", "unit no"],
  ownerName: ["owner", "owner_name", "owner name", "name", "homeowner"],
  email: ["email", "e-mail", "owner email", "email address"],
  phone: ["phone", "owner phone", "phone number", "telephone"],
  mailingAddress: [
    "mailing_address",
    "mailing address",
    "mailing",
    "address",
    "owner address",
  ],
  openingBalance: [
    "opening_balance",
    "opening balance",
    "balance",
    "balance owed",
    "amount owed",
    "starting balance",
  ],
};

function normalizeHeader(h: string): string {
  return h.trim().toLowerCase();
}

function pickField(
  row: Record<string, string>,
  aliases: string[],
): string | null {
  for (const key of Object.keys(row)) {
    if (aliases.includes(normalizeHeader(key))) {
      const v = (row[key] ?? "").trim();
      return v === "" ? null : v;
    }
  }
  return null;
}

/** Parse a spreadsheet money cell: "$1,500.00", "250", "(125.50)" → number. */
export function parseMoneyCell(value: string | null): number | null {
  if (value === null) return null;
  let v = value.trim();
  if (v === "" || v === "-" || v === "—") return null;
  let negative = false;
  if (v.startsWith("(") && v.endsWith(")")) {
    negative = true;
    v = v.slice(1, -1);
  }
  v = v.replace(/[$,]/g, "").trim();
  if (v.startsWith("-")) {
    negative = true;
    v = v.slice(1);
  }
  if (v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return negative ? -n : n;
}

// ---------------------------------------------------------------------------
// Bank statement CSV import (Phase 3): parse in the browser so the
// treasurer previews every line before import. Amounts are signed from
// the BANK's perspective — money into the account is positive — which
// is exactly what bank_statement_lines stores and what the matcher
// expects. The import RPC re-validates everything server-side.
// ---------------------------------------------------------------------------

export interface ParsedBankLine {
  rowNumber: number;
  postedDate: string | null; // YYYY-MM-DD
  description: string | null;
  amount: number | null;
  externalRef: string | null;
  errors: string[];
}

const BANK_HEADER_ALIASES: Record<string, string[]> = {
  date: [
    "date",
    "posted_date",
    "posted date",
    "posting date",
    "transaction date",
    "trans date",
  ],
  description: ["description", "memo", "details", "payee", "name", "note"],
  amount: ["amount", "value", "total", "net"],
  debit: ["debit", "withdrawal", "withdrawals", "money out", "paid out"],
  credit: ["credit", "deposit", "deposits", "money in", "paid in"],
  ref: ["reference", "ref", "external_ref", "check number", "check #"],
};

/** Normalize a bank date cell to YYYY-MM-DD (accepts MM/DD/YYYY too). */
export function parseBankDate(value: string | null): string | null {
  if (!value) return null;
  const v = value.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const us = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/.exec(v);
  if (us) {
    const year = us[3].length === 2 ? `20${us[3]}` : us[3];
    const mm = us[1].padStart(2, "0");
    const dd = us[2].padStart(2, "0");
    return `${year}-${mm}-${dd}`;
  }
  return null;
}

export function parseBankCsv(text: string): {
  rows: ParsedBankLine[];
  fileErrors: string[];
} {
  const result = Papa.parse<Record<string, string>>(text, {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (h) => h.trim(),
  });

  const fileErrors: string[] = result.errors.map(
    (e) => `CSV parse problem near row ${e.row ?? "?"}: ${e.message}`,
  );

  const rows: ParsedBankLine[] = result.data.map((raw, i) => {
    const rowNumber = i + 1;
    const errors: string[] = [];

    const postedDate = parseBankDate(pickField(raw, BANK_HEADER_ALIASES.date));
    if (!postedDate) errors.push("Missing or unreadable date.");

    const description = pickField(raw, BANK_HEADER_ALIASES.description);
    if (!description) errors.push("Missing description.");

    const amountRaw = pickField(raw, BANK_HEADER_ALIASES.amount);
    const debitRaw = pickField(raw, BANK_HEADER_ALIASES.debit);
    const creditRaw = pickField(raw, BANK_HEADER_ALIASES.credit);
    let amount: number | null = null;
    if (amountRaw !== null) {
      amount = parseMoneyCell(amountRaw);
      if (amount === null) {
        errors.push(`Amount "${amountRaw}" is not a number.`);
      }
    } else if (debitRaw !== null || creditRaw !== null) {
      const debit = Math.abs(parseMoneyCell(debitRaw) ?? 0);
      const credit = Math.abs(parseMoneyCell(creditRaw) ?? 0);
      amount = credit - debit;
    } else {
      errors.push("No amount column found on this row.");
    }
    if (amount === 0) errors.push("Zero-amount lines are not imported.");

    return {
      rowNumber,
      postedDate,
      description,
      amount,
      externalRef: pickField(raw, BANK_HEADER_ALIASES.ref),
      errors,
    };
  });

  return { rows, fileErrors };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseRosterCsv(text: string): {
  rows: ParsedRosterRow[];
  fileErrors: string[];
} {
  const result = Papa.parse<Record<string, string>>(text, {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (h) => h.trim(),
  });

  const fileErrors: string[] = result.errors.map(
    (e) => `CSV parse problem near row ${e.row ?? "?"}: ${e.message}`,
  );

  const seenLabels = new Map<string, number>();
  const rows: ParsedRosterRow[] = result.data.map((raw, i) => {
    const rowNumber = i + 1;
    const errors: string[] = [];
    const warnings: string[] = [];

    const unitLabel = pickField(raw, HEADER_ALIASES.unitLabel);
    const ownerName = pickField(raw, HEADER_ALIASES.ownerName);
    const email = pickField(raw, HEADER_ALIASES.email);
    const phoneRaw = pickField(raw, HEADER_ALIASES.phone);
    const phone = phoneRaw === "-" || phoneRaw === "—" ? null : phoneRaw;
    const mailingAddress = pickField(raw, HEADER_ALIASES.mailingAddress);
    const balanceRaw = pickField(raw, HEADER_ALIASES.openingBalance);
    const openingBalance = parseMoneyCell(balanceRaw);

    if (!unitLabel) {
      errors.push("Missing unit label.");
    } else {
      const key = unitLabel.toLowerCase();
      const firstSeen = seenLabels.get(key);
      if (firstSeen !== undefined) {
        errors.push(
          `Duplicate unit label "${unitLabel}" (first seen on row ${firstSeen}).`,
        );
      } else {
        seenLabels.set(key, rowNumber);
      }
    }

    if (!ownerName) {
      errors.push("Missing owner name.");
    }

    if (balanceRaw !== null && openingBalance === null) {
      errors.push(`Opening balance "${balanceRaw}" is not a number.`);
    }

    if (email && !EMAIL_RE.test(email)) {
      errors.push(`Email "${email}" does not look like an email address.`);
    }
    if (!email) {
      warnings.push(
        "No email — this owner cannot be invited to the portal or emailed reminders yet.",
      );
    }
    if (!mailingAddress) {
      warnings.push("No mailing address on file.");
    }

    return {
      rowNumber,
      unitLabel,
      ownerName,
      email,
      phone,
      mailingAddress,
      openingBalance,
      raw,
      errors,
      warnings,
    };
  });

  return { rows, fileErrors };
}
