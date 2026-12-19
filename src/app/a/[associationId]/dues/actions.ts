"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";

async function requireBoard(associationId: string) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/dues?error=` +
        encodeURIComponent("Only board members can manage dues."),
    );
  }
  return membership;
}

function withParam(basePath: string, key: "error" | "notice", message: string) {
  const joiner = basePath.includes("?") ? "&" : "?";
  return `${basePath}${joiner}${key}=${encodeURIComponent(message)}`;
}

function back(basePath: string, key: "error" | "notice", message: string): never {
  redirect(withParam(basePath, key, message));
}

function moneyField(formData: FormData, name: string): number {
  const n = Number(String(formData.get(name) ?? "").replace(/[$,]/g, ""));
  return Number.isFinite(n) ? n : NaN;
}

/**
 * The one schedule-creation path. `errorPath` is where validation
 * problems land; `successPath` is where a saved schedule lands. The
 * Dues page uses itself for both; the setup wizard sends errors back
 * to its dues step and success on to the bank step. Validation and the
 * database write are identical either way.
 */
async function createScheduleInternal(
  associationId: string,
  errorPath: string,
  successPath: string,
  formData: FormData,
) {
  await requireBoard(associationId);

  const name = String(formData.get("name") ?? "").trim();
  const cadence = String(formData.get("cadence") ?? "monthly");
  const amount = moneyField(formData, "amount_per_unit");
  const operating = moneyField(formData, "operating_portion");
  const reserve = moneyField(formData, "reserve_portion");
  const effectiveFrom = String(formData.get("effective_from") ?? "");

  if (!name) back(errorPath, "error", "Give the schedule a name.");
  if (!["monthly", "quarterly"].includes(cadence)) {
    back(errorPath, "error", "Pick how often dues are charged.");
  }
  if (!(amount > 0) || !(operating >= 0) || !(reserve >= 0)) {
    back(errorPath, "error", "Amounts must be numbers, with dues above $0.");
  }
  if (Math.abs(operating + reserve - amount) > 0.001) {
    back(
      errorPath,
      "error",
      `The split must add up: operating ${operating} + reserve ${reserve} is not the dues amount ${amount}.`,
    );
  }
  if (!effectiveFrom) back(errorPath, "error", "Pick the date this schedule starts.");

  // The late-fee rule lives on the schedule and executes exactly as
  // the board configures it. DuesLedger never invents a fee the board
  // did not set (state-law caps arrive with the Phase 5 compliance
  // pack — the board remains responsible for its own bylaws).
  const feeType = String(formData.get("fee_type") ?? "flat");
  const lateFeeRule: Record<string, unknown> = {
    grace_days: Number(formData.get("grace_days") ?? 10) || 0,
    fee_type: feeType,
  };
  if (feeType === "percent") {
    lateFeeRule.fee_percent = Number(formData.get("fee_percent") ?? 0) || 0;
  } else {
    lateFeeRule.fee_amount = moneyField(formData, "fee_amount") || 0;
  }
  const cap = moneyField(formData, "cap_amount");
  if (Number.isFinite(cap) && cap > 0) lateFeeRule.cap_amount = cap;

  const supabase = await createClient();
  const { error } = await supabase.from("dues_schedules").insert({
    association_id: associationId,
    name,
    amount_per_unit: amount,
    cadence,
    operating_portion: operating,
    reserve_portion: reserve,
    effective_from: effectiveFrom,
    late_fee_rule: lateFeeRule,
  });
  if (error) back(errorPath, "error", error.message);

  revalidatePath(`/a/${associationId}/dues`);
  revalidatePath(`/a/${associationId}`);
  back(successPath, "notice", `Schedule "${name}" saved.`);
}

export async function createSchedule(associationId: string, formData: FormData) {
  await createScheduleInternal(
    associationId,
    `/a/${associationId}/dues`,
    `/a/${associationId}/dues`,
    formData,
  );
}

/** Setup-wizard variant: errors stay on the dues step, success moves on to the bank step. */
export async function createScheduleFromSetup(
  associationId: string,
  formData: FormData,
) {
  await createScheduleInternal(
    associationId,
    `/a/${associationId}/setup?step=3`,
    `/a/${associationId}/setup?step=4`,
    formData,
  );
}

export async function generateCharges(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const duesPath = `/a/${associationId}/dues`;
  const period = String(formData.get("period") ?? "").trim() || null;

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("generate_charges", {
    p_association_id: associationId,
    p_period: period,
  });
  if (error) back(duesPath, "error", error.message);

  const result = data as {
    period: string;
    created: number;
    skipped: number;
    total_amount: number;
  };
  revalidatePath(`/a/${associationId}/dues`);
  revalidatePath(`/a/${associationId}`);
  back(
    duesPath,
    "notice",
    `Period ${result.period}: ${result.created} charge(s) created` +
      (result.skipped
        ? `, ${result.skipped} already existed (nothing was double-charged)`
        : "") +
      ".",
  );
}
