"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";

async function requireBoard(associationId: string) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/reserves?error=` +
        encodeURIComponent("Only board members can manage reserves."),
    );
  }
  return membership;
}

function back(
  associationId: string,
  key: "error" | "notice",
  message: string,
): never {
  redirect(
    `/a/${associationId}/reserves?${key}=` + encodeURIComponent(message),
  );
}

function moneyField(formData: FormData, name: string): number {
  const n = Number(String(formData.get(name) ?? "").replace(/[$,]/g, ""));
  return Number.isFinite(n) ? n : NaN;
}

export async function createStudy(associationId: string, formData: FormData) {
  await requireBoard(associationId);

  const studyType = String(formData.get("study_type") ?? "traditional");
  const studyDate = String(formData.get("study_date") ?? "");
  const nextDue = String(formData.get("next_due_date") ?? "") || null;
  const preparedBy = String(formData.get("prepared_by") ?? "").trim() || null;

  if (!["sirs", "traditional", "none_recorded"].includes(studyType)) {
    back(associationId, "error", "Pick a study type.");
  }
  if (!studyDate) back(associationId, "error", "Enter the study date.");

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const { error } = await supabase.from("reserve_studies").insert({
    association_id: associationId,
    study_type: studyType,
    study_date: studyDate,
    next_due_date: nextDue,
    prepared_by: preparedBy,
    created_by_user_id: user?.id ?? null,
  });
  if (error) back(associationId, "error", error.message);

  // A SIRS study's next due date belongs on the compliance calendar
  // the moment it is recorded — derive it now, with the same checked
  // RPC pattern the calendar's own actions use, instead of waiting
  // for someone to click "Sync from facts" over there.
  const { error: syncError } = await supabase.rpc(
    "sync_compliance_deadlines",
    {
      p_association_id: associationId,
    },
  );
  if (syncError) back(associationId, "error", syncError.message);

  revalidatePath(`/a/${associationId}/reserves`);
  revalidatePath(`/a/${associationId}/compliance`);
  revalidatePath(`/a/${associationId}`);
  back(
    associationId,
    "notice",
    "Reserve study recorded. Add its components below so the percent-funded picture can be computed.",
  );
}

export async function addComponent(associationId: string, formData: FormData) {
  await requireBoard(associationId);

  const studyId = String(formData.get("study_id") ?? "");
  const name = String(formData.get("name") ?? "").trim();
  const useful = moneyField(formData, "useful_life_years");
  const remaining = moneyField(formData, "remaining_life_years");
  const replacement = moneyField(formData, "replacement_cost");
  const required = moneyField(formData, "required_balance");
  const fundId = String(formData.get("fund_id") ?? "") || null;

  if (!studyId) back(associationId, "error", "Pick the study this belongs to.");
  if (!name) back(associationId, "error", "Name the component (Roof, Paving, …).");
  if (!(required >= 0)) {
    back(associationId, "error", "The required balance must be a number, $0 or more.");
  }

  const supabase = await createClient();
  const { error } = await supabase.from("reserve_components").insert({
    association_id: associationId,
    study_id: studyId,
    name,
    useful_life_years: Number.isFinite(useful) ? useful : null,
    remaining_life_years: Number.isFinite(remaining) ? remaining : null,
    replacement_cost: Number.isFinite(replacement) ? replacement : null,
    required_balance: required,
    fund_id: fundId,
  });
  if (error) back(associationId, "error", error.message);

  revalidatePath(`/a/${associationId}/reserves`);
  revalidatePath(`/a/${associationId}`);
  back(associationId, "notice", `Component "${name}" added.`);
}

export async function createReserveFund(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);

  const name = String(formData.get("name") ?? "").trim();
  const parentId = String(formData.get("parent_fund_id") ?? "") || null;
  if (!name) back(associationId, "error", "Name the reserve sub-fund.");

  const supabase = await createClient();
  const { error } = await supabase.from("funds").insert({
    association_id: associationId,
    fund_type: "reserve",
    name,
    parent_fund_id: parentId,
  });
  if (error) back(associationId, "error", error.message);

  revalidatePath(`/a/${associationId}/reserves`);
  revalidatePath(`/a/${associationId}`);
  back(
    associationId,
    "notice",
    `Reserve sub-fund "${name}" created. Move money into it with a transfer below.`,
  );
}

export async function postTransfer(associationId: string, formData: FormData) {
  await requireBoard(associationId);

  const fromFund = String(formData.get("from_fund_id") ?? "");
  const toFund = String(formData.get("to_fund_id") ?? "");
  const amount = moneyField(formData, "amount");
  const memo = String(formData.get("memo") ?? "").trim();

  if (!fromFund || !toFund) back(associationId, "error", "Pick both funds.");
  if (fromFund === toFund) {
    back(associationId, "error", "A transfer needs two different funds.");
  }
  if (!(amount > 0)) back(associationId, "error", "Enter an amount above $0.");

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("post_fund_transfer", {
    p_association_id: associationId,
    p_from_fund_id: fromFund,
    p_to_fund_id: toFund,
    p_amount: amount,
    p_memo: memo,
  });
  if (error) back(associationId, "error", error.message);

  const result = data as { out_of_reserve: boolean };
  revalidatePath(`/a/${associationId}/reserves`);
  revalidatePath(`/a/${associationId}`);
  back(
    associationId,
    "notice",
    result.out_of_reserve
      ? "Transfer posted — and flagged: money moved OUT of reserves into operating. It will show in the treasurer packet."
      : "Transfer posted to the ledger.",
  );
}
