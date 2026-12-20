import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/service";
import { runAutopayCron } from "@/lib/autopay";

// Daily autopay run, driven by Vercel Cron (see vercel.json).
//
// Vercel Cron calls this path with an Authorization header of
// "Bearer <CRON_SECRET>" when the CRON_SECRET environment variable
// is set on the project — that shared secret is the only credential:
// no user session exists for a cron call (the middleware exempts
// this path for the same reason it exempts the Stripe webhook, and
// this check is what stands in its place). Anything without the
// exact secret gets a 401 and nothing runs.
//
// The run itself is lib/autopay's runAutopayCron: for every
// association with an active enrollment, charge each enrolled unit's
// charges whose due date has arrived — one payment per charge,
// guarded in code and by the payments_one_live_autopay_per_charge
// unique index, so a re-run (or a board's manual "Run autopay now"
// in the same hour) can never charge a charge twice.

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

  const today = new Date().toISOString().slice(0, 10);
  const db = createServiceClient();
  const totals = await runAutopayCron(db, today);
  return NextResponse.json({ ok: true, date: today, ...totals });
}
