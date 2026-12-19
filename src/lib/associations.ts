import { createClient } from "@/lib/supabase/server";
import { isBoardRole, type Membership } from "@/lib/types";

/** The signed-in user's membership in one association, or null. */
export async function getMembership(
  associationId: string,
): Promise<Membership | null> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;

  const { data } = await supabase
    .from("memberships")
    .select("id, association_id, user_id, role, is_primary_contact")
    .eq("association_id", associationId)
    .eq("user_id", user.id)
    .maybeSingle();

  return (data as Membership | null) ?? null;
}

/** Same as getMembership, but only returns a value for board roles. */
export async function getBoardMembership(
  associationId: string,
): Promise<Membership | null> {
  const membership = await getMembership(associationId);
  if (!membership || !isBoardRole(membership.role)) return null;
  return membership;
}
