"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";

async function requireBoard(associationId: string) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/bank?error=` +
        encodeURIComponent("Only board members can reconcile the bank account."),
    );
  }
  return membership;
}

function back(
  associationId: string,
  key: "error" | "notice",
  message: string,
): never {
  redirect(`/a/${associationId}/bank?${key}=` + encodeURIComponent(message));
}

function refresh(associationId: string) {
  revalidatePath(`/a/${associationId}/bank`);
  revalidatePath(`/a/${associationId}`);
}

export async function importLines(associationId: string, formData: FormData) {
  await requireBoard(associationId);

  const fileName = String(formData.get("file_name") ?? "statement.csv");
  let lines: unknown;
  try {
    lines = JSON.parse(String(formData.get("lines_json") ?? "[]"));
  } catch {
    back(associationId, "error", "The statement lines could not be read.");
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("import_bank_lines", {
    p_association_id: associationId,
    p_file_name: fileName,
    p_lines: lines,
  });
  if (error) back(associationId, "error", error.message);

  const result = data as { lines_imported: number };
  refresh(associationId);
  back(
    associationId,
    "notice",
    `${result.lines_imported} statement line(s) imported. Run auto-match, then a reconciliation.`,
  );
}

export async function autoMatch(associationId: string) {
  await requireBoard(associationId);
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("auto_match_bank_lines", {
    p_association_id: associationId,
  });
  if (error) back(associationId, "error", error.message);

  const result = data as { matched: number; ambiguous_left_unmatched: number };
  refresh(associationId);
  back(
    associationId,
    "notice",
    `Auto-match paired ${result.matched} line(s)` +
      (result.ambiguous_left_unmatched
        ? `; ${result.ambiguous_left_unmatched} had more than one possible match and were left for you to resolve by hand.`
        : "."),
  );
}

export async function matchLine(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const lineId = String(formData.get("line_id") ?? "");
  const target = String(formData.get("target") ?? "");
  const [kind, targetId] = target.split(":");
  if (!lineId || !targetId || !["payment", "entry"].includes(kind)) {
    back(associationId, "error", "Pick what this line matches.");
  }

  const supabase = await createClient();
  const { error } = await supabase.rpc("match_bank_line", {
    p_line_id: lineId,
    p_payment_id: kind === "payment" ? targetId : null,
    p_ledger_entry_id: kind === "entry" ? targetId : null,
  });
  if (error) back(associationId, "error", error.message);

  refresh(associationId);
  back(associationId, "notice", "Line matched.");
}

export async function unmatchLine(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const lineId = String(formData.get("line_id") ?? "");
  const supabase = await createClient();
  const { error } = await supabase.rpc("unmatch_bank_line", {
    p_line_id: lineId,
  });
  if (error) back(associationId, "error", error.message);

  refresh(associationId);
  back(associationId, "notice", "Line unmatched — it will show as unexplained until it is matched or set aside.");
}

export async function addBankLineMatches(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const lineId = String(formData.get("line_id") ?? "");
  const paymentIds = formData
    .getAll("payment_id")
    .map((v) => String(v))
    .filter(Boolean);
  const entryIds = formData
    .getAll("entry_id")
    .map((v) => String(v))
    .filter(Boolean);
  if (!lineId || (paymentIds.length === 0 && entryIds.length === 0)) {
    back(associationId, "error", "Tick at least one payment or expense to match.");
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("add_bank_line_matches", {
    p_line_id: lineId,
    p_payment_ids: paymentIds,
    p_ledger_entry_ids: entryIds,
  });
  if (error) back(associationId, "error", error.message);

  const result = data as { added: number; state: string };
  refresh(associationId);
  back(
    associationId,
    "notice",
    result.state === "matched"
      ? `Matched ${result.added} item(s) — the line is fully explained now.`
      : `Matched ${result.added} item(s) — the line is partly explained; the rest still needs matching or a note.`,
  );
}

export async function removeBankLineMatch(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const matchId = String(formData.get("match_id") ?? "");
  if (!matchId) back(associationId, "error", "Missing match.");

  const supabase = await createClient();
  const { error } = await supabase.rpc("remove_bank_line_match", {
    p_match_id: matchId,
  });
  if (error) back(associationId, "error", error.message);

  refresh(associationId);
  back(
    associationId,
    "notice",
    "Match removed — that payment or expense is free to match somewhere else.",
  );
}

export async function ignoreLine(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const lineId = String(formData.get("line_id") ?? "");
  const note = String(formData.get("note") ?? "").trim() || null;
  const supabase = await createClient();
  const { error } = await supabase.rpc("ignore_bank_line", {
    p_line_id: lineId,
    p_note: note,
  });
  if (error) back(associationId, "error", error.message);

  refresh(associationId);
  back(associationId, "notice", "Line set aside with your note on the record.");
}

export async function runReconciliation(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const from = String(formData.get("period_from") ?? "") || null;
  const to = String(formData.get("period_to") ?? "") || null;

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("run_bank_reconciliation", {
    p_association_id: associationId,
    p_from: from,
    p_to: to,
  });
  if (error) back(associationId, "error", error.message);

  const result = data as {
    status: string;
    lines_unmatched: number;
    unclaimed_ledger_items: unknown[];
  };
  refresh(associationId);
  back(
    associationId,
    result.status === "matched" ? "notice" : "error",
    result.status === "matched"
      ? "Reconciliation matched: every bank line is explained and every payment and expense is on the statement."
      : `Reconciliation found a mismatch: ${result.lines_unmatched} unexplained bank line(s), ${result.unclaimed_ledger_items.length} ledger item(s) missing from the statement. They are listed in the run below and in the treasurer packet until resolved.`,
  );
}

export async function refreshCache(associationId: string) {
  await requireBoard(associationId);
  const supabase = await createClient();
  const { error } = await supabase.rpc("refresh_fund_balance_cache", {
    p_association_id: associationId,
  });
  if (error) back(associationId, "error", error.message);

  refresh(associationId);
  back(associationId, "notice", "Saved balances updated from the books.");
}

export async function runVerification(associationId: string) {
  await requireBoard(associationId);
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("run_balance_verification", {
    p_association_id: associationId,
  });
  if (error) back(associationId, "error", error.message);

  const result = data as { status: string; funds_mismatched: number };
  refresh(associationId);
  back(
    associationId,
    result.status === "matched" ? "notice" : "error",
    result.status === "matched"
      ? "Balance check matched: the saved balances agree with the books, fund by fund."
      : `Balance check found ${result.funds_mismatched} fund(s) whose saved balance disagrees with the books. The books are the truth — update the saved balances, and if it happens again, treat it as a bug to report.`,
  );
}
