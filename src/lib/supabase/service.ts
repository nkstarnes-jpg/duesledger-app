import { createClient as createSupabaseClient } from "@supabase/supabase-js";

// Service-role Supabase client. Bypasses RLS — server-only, used by
// the Stripe webhook route (Stripe is not a signed-in user) and by
// fixture-mode simulation actions. NEVER import this from client
// components, and never expose SUPABASE_SERVICE_ROLE_KEY to the
// browser (it is not NEXT_PUBLIC_*, so Next.js keeps it server-side).

export function createServiceClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error(
      "NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set for service-role operations (webhooks, autopay runs).",
    );
  }
  return createSupabaseClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
