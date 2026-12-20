"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { emailSendingReady } from "@/lib/email/provider";
import { inviteResultMessage, type InviteCounts } from "@/lib/invites";

async function requireBoard(associationId: string) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/roster?error=` +
        encodeURIComponent("Only board members can change the roster."),
    );
  }
  return membership;
}

function back(associationId: string, message: string): never {
  redirect(
    `/a/${associationId}/roster?error=` + encodeURIComponent(message),
  );
}

// Success leaves by redirect, like the other list-feeding actions:
// the redirect forces a fresh server render, so the roster on screen
// is the roster as saved — never the pre-save list.
function done(associationId: string, message: string): never {
  redirect(
    `/a/${associationId}/roster?notice=` + encodeURIComponent(message),
  );
}

export async function addUnit(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const unitLabel = String(formData.get("unit_label") ?? "").trim();
  const building = String(formData.get("building") ?? "").trim() || null;
  if (!unitLabel) back(associationId, "Unit label is required.");

  const supabase = await createClient();
  const { error } = await supabase.from("units").insert({
    association_id: associationId,
    unit_label: unitLabel,
    building,
  });
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/roster`);
  revalidatePath(`/a/${associationId}`);
  done(associationId, `Unit ${unitLabel} added.`);
}

export async function addOwner(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const unitId = String(formData.get("unit_id") ?? "");
  const displayName = String(formData.get("display_name") ?? "").trim();
  const start =
    String(formData.get("ownership_start") ?? "") ||
    new Date().toISOString().slice(0, 10);
  const replaceCurrent = formData.get("replace_current") === "on";
  if (!unitId || !displayName) {
    back(associationId, "Pick a unit and enter the owner's name.");
  }

  const supabase = await createClient();

  if (replaceCurrent) {
    // A sale/transfer: close the current owner's row the day the new
    // ownership starts. History is kept — the old row is never deleted.
    const { error: endError } = await supabase
      .from("owners")
      .update({ ownership_end: start })
      .eq("unit_id", unitId)
      .is("ownership_end", null);
    if (endError) back(associationId, endError.message);
  }

  const { error } = await supabase.from("owners").insert({
    association_id: associationId,
    unit_id: unitId,
    display_name: displayName,
    email: String(formData.get("email") ?? "").trim() || null,
    phone: String(formData.get("phone") ?? "").trim() || null,
    mailing_address:
      String(formData.get("mailing_address") ?? "").trim() || null,
    paper_only: formData.get("paper_only") === "on",
    ownership_start: start,
  });
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/roster`);
  done(associationId, `${displayName} is on the roster.`);
}

export async function updateOwner(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const ownerId = String(formData.get("owner_id") ?? "");
  if (!ownerId) back(associationId, "Missing owner.");

  const supabase = await createClient();
  const { error } = await supabase
    .from("owners")
    .update({
      display_name: String(formData.get("display_name") ?? "").trim(),
      email: String(formData.get("email") ?? "").trim() || null,
      phone: String(formData.get("phone") ?? "").trim() || null,
      mailing_address:
        String(formData.get("mailing_address") ?? "").trim() || null,
      paper_only: formData.get("paper_only") === "on",
    })
    .eq("id", ownerId)
    .eq("association_id", associationId);
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/roster`);
  done(associationId, "Owner updated.");
}

// Mark Check Received (Phase 4): the fast path for a paper check. The
// check is recorded through record_manual_payment — the exact RPC the
// Stripe webhook path ends in — so a check allocates across the unit's
// open charges (oldest first) and posts to the two funds identically
// to an electronic payment; only the method (and optional check
// number) differs. A check covering several months is split here, one
// RPC call per charge, each capped at what that charge is still owed.
export async function markCheckReceived(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const unitId = String(formData.get("unit_id") ?? "");
  const amount = Number(formData.get("amount") ?? "");
  const receivedOn = String(formData.get("received_on") ?? "") || null;
  const checkNumber = String(formData.get("check_number") ?? "").trim() || null;
  const memo = String(formData.get("memo") ?? "").trim() || null;
  if (!unitId) back(associationId, "Missing unit.");
  if (!Number.isFinite(amount) || amount <= 0) {
    back(associationId, "Enter the check amount.");
  }

  const supabase = await createClient();

  const { data: chargesData } = await supabase
    .from("charges")
    .select("id, amount, due_date")
    .eq("association_id", associationId)
    .eq("unit_id", unitId)
    .in("status", ["open", "partially_paid"])
    .order("due_date", { ascending: true });
  const openCharges = (chargesData ?? []) as {
    id: string;
    amount: number | string;
    due_date: string;
  }[];
  if (openCharges.length === 0) {
    back(associationId, "This unit has no open charges to pay.");
  }

  const { data: allocationsData } = await supabase
    .from("payment_allocations")
    .select("charge_id, amount, payments!inner(status)")
    .eq("unit_id", unitId);
  const paidByCharge = new Map<string, number>();
  for (const a of (allocationsData ?? []) as unknown as {
    charge_id: string;
    amount: number | string;
    payments: { status: string };
  }[]) {
    if (a.payments.status === "succeeded") {
      paidByCharge.set(
        a.charge_id,
        (paidByCharge.get(a.charge_id) ?? 0) + Number(a.amount),
      );
    }
  }

  // Refuse up front if the check is more than the unit owes — never
  // record half a check and then complain.
  const owedByCharge = openCharges.map((charge) => ({
    id: charge.id,
    owedCents:
      Math.round(Number(charge.amount) * 100) -
      Math.round((paidByCharge.get(charge.id) ?? 0) * 100),
  }));
  const totalOwedCents = owedByCharge.reduce(
    (sum, c) => sum + Math.max(0, c.owedCents),
    0,
  );
  let remaining = Math.round(amount * 100);
  if (remaining > totalOwedCents) {
    back(
      associationId,
      "That check is more than the unit owes — record only what is owed and handle the overpayment separately.",
    );
  }

  for (const charge of owedByCharge) {
    if (remaining <= 0) break;
    if (charge.owedCents <= 0) continue;
    const applied = Math.min(remaining, charge.owedCents);
    const { error } = await supabase.rpc("record_manual_payment", {
      p_association_id: associationId,
      p_unit_id: unitId,
      p_charge_id: charge.id,
      p_method: "check",
      p_amount: applied / 100,
      p_received_on: receivedOn,
      p_memo: memo,
      p_check_number: checkNumber,
    });
    if (error) back(associationId, error.message);
    remaining -= applied;
  }

  revalidatePath(`/a/${associationId}/roster`);
  revalidatePath(`/a/${associationId}/payments`);
  revalidatePath(`/a/${associationId}`);
  done(
    associationId,
    "Check recorded and posted to the ledger — see Payments for the record.",
  );
}

// Invite owners (migration 28): the bulk send. The RPC does the
// sorting — current owners with an email who are not paper-only,
// have not signed in, and have not been invited yet — queues one
// email each through the outbox, and stamps invited_at so this
// button can never invite the same owner twice. Email readiness is
// checked HERE, in plain words, before anything is queued: rows
// queued while no provider is configured would sit in 'queued'
// looking sent, and the board would never know.
export async function inviteOwners(associationId: string) {
  await requireBoard(associationId);
  if (!emailSendingReady()) {
    back(
      associationId,
      "Email is not set up yet, so invites can't be sent. Owners can still sign in at www.duesledger.com with the email address on their record.",
    );
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("invite_owners", {
    p_association_id: associationId,
  });
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/roster`);
  revalidatePath(`/a/${associationId}/setup`);
  revalidatePath(`/a/${associationId}`);
  done(associationId, inviteResultMessage(data as InviteCounts));
}

// Resend one owner's invite — the deliberate exception to the
// never-twice rule: one owner, one tap, from their Edit panel. The
// RPC refuses, in plain words, owners who have signed in, are
// paper-only, have no email, or no longer own the unit.
export async function resendOwnerInvite(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const ownerId = String(formData.get("owner_id") ?? "");
  if (!ownerId) back(associationId, "Missing owner.");
  if (!emailSendingReady()) {
    back(
      associationId,
      "Email is not set up yet, so invites can't be sent. Owners can still sign in at www.duesledger.com with the email address on their record.",
    );
  }

  const supabase = await createClient();
  const { data: ownerData } = await supabase
    .from("owners")
    .select("display_name")
    .eq("id", ownerId)
    .eq("association_id", associationId)
    .maybeSingle();
  const ownerName =
    (ownerData as { display_name: string } | null)?.display_name ?? "the owner";

  const { error } = await supabase.rpc("resend_owner_invite", {
    p_owner_id: ownerId,
  });
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/roster`);
  done(associationId, `Invite sent to ${ownerName}.`);
}

export async function endOwnership(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const ownerId = String(formData.get("owner_id") ?? "");
  const end =
    String(formData.get("ownership_end") ?? "") ||
    new Date().toISOString().slice(0, 10);
  if (!ownerId) back(associationId, "Missing owner.");

  const supabase = await createClient();
  const { error } = await supabase
    .from("owners")
    .update({ ownership_end: end })
    .eq("id", ownerId)
    .eq("association_id", associationId)
    .is("ownership_end", null);
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/roster`);
  done(associationId, "Ownership ended — the record stays in the history.");
}
