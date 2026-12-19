"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";

async function requireBoard(associationId: string) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/expenses?error=` +
        encodeURIComponent("Only board members can record expenses."),
    );
  }
  return membership;
}

function back(associationId: string, message: string): never {
  redirect(
    `/a/${associationId}/expenses?error=` + encodeURIComponent(message),
  );
}

// Success leaves by redirect, like every other list-feeding action in
// the app: the redirect forces a brand-new server render of the page,
// so the history below always re-reads the books. (Returning in place
// after revalidatePath left the just-rendered list on screen — the
// Dec 19 shakedown watched a recorded expense missing until a manual
// reload.)
function done(associationId: string, message: string): never {
  redirect(
    `/a/${associationId}/expenses?notice=` + encodeURIComponent(message),
  );
}

// Expenses are recorded through the record_expense RPC: it writes the
// expense row and its ledger entry in one transaction, tagged to the
// chosen fund. The entry is a normal ledger row — the funds' balances
// move because the ledger says so, never by editing a stored number.
export async function recordExpense(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const fundId = String(formData.get("fund_id") ?? "");
  const amount = Number(formData.get("amount") ?? "");
  const category = String(formData.get("category") ?? "general").trim() || "general";
  const vendor = String(formData.get("vendor") ?? "").trim() || null;
  const expenseDate = String(formData.get("expense_date") ?? "") || null;
  const notes = String(formData.get("notes") ?? "").trim() || null;
  const receiptDocumentId =
    String(formData.get("receipt_document_id") ?? "") || null;

  if (!fundId) back(associationId, "Pick the fund this expense came out of.");
  if (!Number.isFinite(amount) || amount <= 0) {
    back(associationId, "Enter the expense amount.");
  }

  const supabase = await createClient();
  const { error } = await supabase.rpc("record_expense", {
    p_association_id: associationId,
    p_fund_id: fundId,
    p_amount: amount,
    p_category: category,
    p_vendor: vendor,
    p_expense_date: expenseDate,
    p_notes: notes,
    p_receipt_document_id: receiptDocumentId,
  });
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/expenses`);
  revalidatePath(`/a/${associationId}`);
  done(associationId, "Expense recorded and posted to the ledger.");
}

// A wrong expense is never edited or deleted: reverse_expense posts the
// offsetting entry and links it, so the books show both the mistake and
// its correction (DATA_MODEL: corrections are reversal entries).
export async function reverseExpense(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const expenseId = String(formData.get("expense_id") ?? "");
  const reason = String(formData.get("reason") ?? "").trim() || null;
  if (!expenseId) back(associationId, "Missing expense.");

  const supabase = await createClient();
  const { error } = await supabase.rpc("reverse_expense", {
    p_expense_id: expenseId,
    p_reason: reason,
  });
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/expenses`);
  revalidatePath(`/a/${associationId}`);
  done(
    associationId,
    "Expense reversed — the offsetting entry is on the books.",
  );
}
