// The public sales demo (/demo) reads ONE association: the fictional
// Palmetto Dunes board seeded by scripts/seed-demo.mjs. The parent
// deploy sets NEXT_PUBLIC_DEMO_ASSOCIATION_ID to the seeded row's id;
// the fallback constant below is the deterministic id the seed script
// tries first, so a fresh deploy works before the env var lands.
//
// This id is not a secret and grants nothing by itself: /demo reads
// through the service-role client on the server and renders values
// only — there is no write path anywhere on the page.

export const DEMO_ASSOCIATION_ID =
  process.env.NEXT_PUBLIC_DEMO_ASSOCIATION_ID ??
  "00000000-0000-4000-8000-00000000de36";

export const DEMO_LEGAL_NAME = "Palmetto Dunes Condominium Association, Inc.";
export const DEMO_DISPLAY_NAME = "Palmetto Dunes Condominium Association (Demo)";
