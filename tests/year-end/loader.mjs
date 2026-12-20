// Resolve hook for the year-end suite: maps the app's "@/…" import
// alias onto src/, and swaps "@/lib/supabase/server" for a stub —
// getYearEndData takes its client as an argument, so the tests pass
// a fake client and the real server module (cookies, Next headers)
// never loads.
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = join(here, "..", "..");
const stub = pathToFileURL(join(here, "stubs", "server.mjs")).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@/lib/supabase/server") {
    return { url: stub, shortCircuit: true };
  }
  if (specifier.startsWith("@/")) {
    return {
      url: pathToFileURL(
        join(appRoot, "src", `${specifier.slice(2)}.ts`),
      ).href,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
