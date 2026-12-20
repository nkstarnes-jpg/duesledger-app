import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/service";
import { drainEmailOutbox } from "@/lib/email/send";

// Email outbox drain, driven by Vercel Cron (see vercel.json).
//
// Same credential shape as the autopay cron: Vercel Cron sends
// "Authorization: Bearer <CRON_SECRET>", the middleware exempts this
// path for that reason, and this check is what stands in its place.
// Anything without the exact secret gets a 401 and nothing runs.
//
// The drain itself is lib/email/send: it sends queued rows through
// the configured provider (Resend). While no provider key is set it
// is an honest no-op — the result says configured:false and how many
// emails are waiting — so this route can run safely from the day it
// ships, before the provider account exists.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "CRON_SECRET is not configured." },
      { status: 500 },
    );
  }
  if (req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const db = createServiceClient();
  const result = await drainEmailOutbox(db);
  return NextResponse.json({ ok: true, ...result });
}
