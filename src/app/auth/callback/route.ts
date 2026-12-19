import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

// Supabase Auth email links (confirmation, password reset) land here with a
// code; exchange it for a session, then send the user on. Locally, email
// confirmation is disabled in supabase/config.toml, so this route matters
// for the hosted project.
export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  const code = searchParams.get("code");
  const next = searchParams.get("next") ?? "/";

  if (code) {
    const supabase = await createClient();
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error) {
      // Phase 4: a homeowner who arrived by magic link gets their owner
      // records claimed here — the RPC links every owners row whose
      // email matches the login and grants the read-only 'owner'
      // membership. Idempotent; a no-op for board logins and for
      // emails no association has on file.
      await supabase.rpc("claim_owner_portal");
      return NextResponse.redirect(`${origin}${next}`);
    }
  }

  return NextResponse.redirect(`${origin}/login`);
}
