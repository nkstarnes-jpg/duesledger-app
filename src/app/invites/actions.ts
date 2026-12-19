"use server";

import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

// Accepting a board invite from the signed-in home screen. The RPC
// does the real work and the real guarding: it reads the caller's
// email from their own profile and only accepts an invite addressed
// to that email. This action is just the door.
export async function acceptInvite(inviteId: string) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const { error } = await supabase.rpc("accept_board_invite", {
    p_invite_id: inviteId,
  });
  if (error) {
    redirect("/?error=" + encodeURIComponent(error.message));
  }
  redirect(
    "/?notice=" +
      encodeURIComponent(
        "You're on the board — the association is in your list below.",
      ),
  );
}
