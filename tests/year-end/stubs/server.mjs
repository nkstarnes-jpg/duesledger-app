// Stub for "@/lib/supabase/server" — see loader.mjs. The year-end
// suite passes a fake client straight to getYearEndData, so this is
// never called; it exists so the module import resolves.
export async function createClient() {
  throw new Error(
    "stub: year-end tests pass a fake client to getYearEndData directly",
  );
}
