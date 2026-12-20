import type { SupabaseClient } from "@supabase/supabase-js";
import { getEmailProvider } from "./provider";

// The outbox drain. Called by /api/cron/email on a short cycle.
//
// Rows were queued by the database in the same transaction as the
// event they announce (a question asked, a reply sent, a broadcast
// posted), so the queue is the record: nothing here invents mail,
// and a row is only ever marked sent after the provider accepted it.
//
// Failure handling is deliberately boring: a failed send goes back
// to 'queued' with the error written on the row and its attempt
// count raised; after MAX_ATTEMPTS tries the row is 'failed' and
// stays visible in the table for a human. A provider that is not
// configured at all is not an error — the drain reports
// configured:false and every row keeps waiting.

const MAX_ATTEMPTS = 5;
const BATCH_SIZE = 25;

interface OutboxRow {
  id: string;
  recipient_email: string;
  recipient_name: string | null;
  subject: string;
  body: string;
  attempts: number;
}

export interface DrainResult {
  configured: boolean;
  sent: number;
  retried: number;
  failed: number;
  waiting: number;
}

export async function drainEmailOutbox(
  db: SupabaseClient,
): Promise<DrainResult> {
  const provider = getEmailProvider();
  if (!provider) {
    const { count } = await db
      .from("email_outbox")
      .select("id", { count: "exact", head: true })
      .eq("status", "queued");
    return {
      configured: false,
      sent: 0,
      retried: 0,
      failed: 0,
      waiting: count ?? 0,
    };
  }

  const { data, error } = await db
    .from("email_outbox")
    .select("id, recipient_email, recipient_name, subject, body, attempts")
    .eq("status", "queued")
    .lt("attempts", MAX_ATTEMPTS)
    .order("created_at", { ascending: true })
    .limit(BATCH_SIZE);
  if (error) throw new Error(`Outbox read failed: ${error.message}`);

  const rows = (data ?? []) as OutboxRow[];
  let sent = 0;
  let retried = 0;
  let failed = 0;

  for (const row of rows) {
    // Claim the row first, so two drains racing (a cron tick and a
    // manual one) can never send the same email twice: the update
    // only lands while the row is still queued.
    const { data: claimed } = await db
      .from("email_outbox")
      .update({ status: "sending", attempts: row.attempts + 1 })
      .eq("id", row.id)
      .eq("status", "queued")
      .select("id");
    if (!claimed || claimed.length === 0) continue;

    try {
      const result = await provider.send({
        to: row.recipient_email,
        toName: row.recipient_name,
        subject: row.subject,
        text: row.body,
      });
      await db
        .from("email_outbox")
        .update({
          status: "sent",
          sent_at: new Date().toISOString(),
          provider_id: result.providerId,
          last_error: null,
        })
        .eq("id", row.id);
      sent += 1;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const exhausted = row.attempts + 1 >= MAX_ATTEMPTS;
      await db
        .from("email_outbox")
        .update({
          status: exhausted ? "failed" : "queued",
          last_error: message.slice(0, 1000),
        })
        .eq("id", row.id);
      if (exhausted) failed += 1;
      else retried += 1;
    }
  }

  const { count } = await db
    .from("email_outbox")
    .select("id", { count: "exact", head: true })
    .eq("status", "queued");

  return { configured: true, sent, retried, failed, waiting: count ?? 0 };
}
