"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { BOARD_ROLES, type MembershipRole } from "@/lib/types";

async function requireBoard(associationId: string) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/board?error=` +
        encodeURIComponent("Only board members can manage the board list."),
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
    `/a/${associationId}/board?${key}=` + encodeURIComponent(message),
  );
}

// Roles an invite can carry: the board roles, plus the view-only
// bookkeeper seat. Never "owner" — owners join through the roster,
// not the board list.
const INVITABLE_ROLES: MembershipRole[] = [...BOARD_ROLES, "bookkeeper_view"];

export async function inviteBoardMember(
  associationId: string,
  formData: FormData,
) {
  const membership = await requireBoard(associationId);
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const role = String(formData.get("role") ?? "board_member") as MembershipRole;
  if (!email || !email.includes("@")) {
    back(associationId, "error", "Enter the email address to invite.");
  }
  if (!INVITABLE_ROLES.includes(role)) {
    back(associationId, "error", "Pick a board role for the invite.");
  }

  const supabase = await createClient();

  // Already on the board? Say so instead of stacking a dead invite.
  const { data: profiles } = await supabase
    .from("profiles")
    .select("id")
    .eq("email", email)
    .maybeSingle();
  if (profiles) {
    const { data: existing } = await supabase
      .from("memberships")
      .select("id")
      .eq("association_id", associationId)
      .eq("user_id", (profiles as { id: string }).id)
      .maybeSingle();
    if (existing) {
      back(
        associationId,
        "error",
        "That person is already on this board — no invite needed.",
      );
    }
  }

  const { error } = await supabase.from("board_invites").insert({
    association_id: associationId,
    email,
    role,
    invited_by_user_id: membership.user_id,
  });
  if (error) {
    back(
      associationId,
      "error",
      error.message.includes("board_invites_one_pending_per_email")
        ? "That email already has an invite waiting. Cancel it below before sending another."
        : error.message,
    );
  }

  revalidatePath(`/a/${associationId}/board`);
  back(
    associationId,
    "notice",
    `Invite sent to ${email}. It appears on their DuesLedger home screen when they sign in with that email address.`,
  );
}

export async function cancelInvite(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const inviteId = String(formData.get("invite_id") ?? "");
  if (!inviteId) back(associationId, "error", "Missing invite.");

  const supabase = await createClient();
  const { error } = await supabase
    .from("board_invites")
    .delete()
    .eq("id", inviteId)
    .eq("association_id", associationId)
    .is("accepted_at", null);
  if (error) back(associationId, "error", error.message);

  revalidatePath(`/a/${associationId}/board`);
  back(associationId, "notice", "Invite cancelled.");
}

export async function removeBoardMember(
  associationId: string,
  formData: FormData,
) {
  const membership = await requireBoard(associationId);
  const membershipId = String(formData.get("membership_id") ?? "");
  if (!membershipId) back(associationId, "error", "Missing board member.");

  const supabase = await createClient();

  const { data: targetData } = await supabase
    .from("memberships")
    .select("id, user_id")
    .eq("id", membershipId)
    .eq("association_id", associationId)
    .maybeSingle();
  const target = targetData as { id: string; user_id: string } | null;
  if (!target) {
    back(associationId, "error", "That person is no longer on the board list.");
  }
  if (target.user_id === membership.user_id) {
    back(
      associationId,
      "error",
      "You cannot remove yourself — another board member has to do that.",
    );
  }

  const { data: profileData } = await supabase
    .from("profiles")
    .select("email, full_name")
    .eq("id", target.user_id)
    .maybeSingle();
  const profile = profileData as {
    email: string;
    full_name: string;
  } | null;
  const name = profile?.full_name || profile?.email || "That board member";

  // The delete runs under the memberships_delete_board RLS policy
  // (board members only), and the never-zero-board-admins trigger
  // refuses to remove the last board member — its message is turned
  // into plain words below, never shown raw.
  const { error } = await supabase
    .from("memberships")
    .delete()
    .eq("id", membershipId)
    .eq("association_id", associationId);
  if (error) {
    back(
      associationId,
      "error",
      error.message.includes("must keep at least one board member")
        ? `${name} is the last board member, and the board must always keep at least one. Add someone else first, then remove them.`
        : error.message,
    );
  }

  revalidatePath(`/a/${associationId}/board`);
  back(associationId, "notice", `${name} removed from the board.`);
}
