import { createClient } from "@/lib/supabase/server";

/**
 * Re-derive the compliance calendar from the association's facts.
 *
 * This is the "calendar keeps itself current" path: when a board
 * member opens the Compliance page, we run the exact same
 * sync_compliance_deadlines RPC the manual "Sync from facts" button
 * uses. The RPC is idempotent (it upserts derived deadlines by
 * source and removes any the facts no longer support), so calling
 * it on every page load is safe: a load where nothing changed
 * changes nothing, and a fact saved anywhere else — building facts,
 * a reserve study — shows up here without a manual sync.
 *
 * Returns true when the sync ran cleanly, and false in every other
 * case (RPC refused, caller not a board member). It never throws —
 * a failed sync must never break the page that triggered it; the
 * board just sees the calendar as of the last good sync.
 */
export async function ensureComplianceSynced(
  associationId: string,
): Promise<boolean> {
  try {
    const supabase = await createClient();
    const { error } = await supabase.rpc("sync_compliance_deadlines", {
      p_association_id: associationId,
    });
    return !error;
  } catch {
    return false;
  }
}
