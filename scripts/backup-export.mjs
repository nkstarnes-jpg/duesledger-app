#!/usr/bin/env node
// DuesLedger — nightly backup export (the $0 route; checklist #8).
//
// Supabase's free plan has no automated backups, so the books back
// themselves up: this script walks every table in the public schema
// through the Supabase Management API (the same --remote pattern the
// deploys use — no direct Postgres connection from the host), writes
// one JSON file per table plus a storage-object manifest, and stamps
// a manifest with row counts. A restore loads the files back into a
// fresh database built from the migrations; the drill in
// tests/db/run-phase5.mjs proves the round trip and that balances
// reconcile afterwards.
//
// The export format is deliberately boring: <table>.json containing
//   { "table": "<name>", "rows": [ {column: value, ...}, ... ] }
// — the exact shape the restore drill consumes.
//
// Usage:
//   SUPABASE_ACCESS_TOKEN=sbp_... \
//   SUPABASE_PROJECT_REF=fwfsavnvmoefgedkxkys \
//     node scripts/backup-export.mjs [output-dir]
//
// Output defaults to ./backups/<YYYY-MM-DD>/ under the current
// directory. Scheduling (nightly cron on the host) is wired up at
// deploy time; this script is the whole mechanism.
//
// What it does NOT back up: auth.users internals beyond the public
// profiles rows (Supabase Auth is the identity store; profiles carry
// the app-level identity), and file BYTES in storage — the manifest
// lists every object so a byte-level copy can be reconciled against
// it. Both limits are stated here rather than discovered later.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const token = process.env.SUPABASE_ACCESS_TOKEN;
const projectRef =
  process.env.SUPABASE_PROJECT_REF ??
  (process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').match(
    /https:\/\/([a-z0-9]+)\.supabase\.co/,
  )?.[1];

if (!token || !projectRef) {
  console.error(
    'Set SUPABASE_ACCESS_TOKEN and SUPABASE_PROJECT_REF (or NEXT_PUBLIC_SUPABASE_URL).',
  );
  process.exit(2);
}

const stamp = new Date().toISOString().slice(0, 10);
const outDir = process.argv[2] ?? join('backups', stamp);
mkdirSync(outDir, { recursive: true });

async function runQuery(sql) {
  const res = await fetch(
    `https://api.supabase.com/v1/projects/${projectRef}/database/query`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query: sql }),
    },
  );
  if (!res.ok) {
    throw new Error(
      `Management API query failed (${res.status}): ${await res.text()}`,
    );
  }
  return res.json();
}

const tableRows = await runQuery(`
  select table_name
  from information_schema.tables
  where table_schema = 'public' and table_type = 'BASE TABLE'
  order by table_name
`);

const manifest = {
  exported_at: new Date().toISOString(),
  project_ref: projectRef,
  format: 'duesledger-backup-v1',
  tables: {},
  storage_objects: 0,
};

for (const { table_name } of tableRows) {
  if (!/^[a-z0-9_]+$/.test(table_name)) {
    throw new Error(`unexpected table name, refusing to export: ${table_name}`);
  }
  const result = await runQuery(`
    select coalesce(jsonb_agg(t), '[]'::jsonb) as rows
    from (select * from public."${table_name}") t
  `);
  const rows = result[0]?.rows ?? [];
  writeFileSync(
    join(outDir, `${table_name}.json`),
    JSON.stringify({ table: table_name, rows }, null, 2),
  );
  manifest.tables[table_name] = rows.length;
  console.log(`${table_name}: ${rows.length} rows`);
}

// Storage manifest: the vault's object list (bytes live in the
// bucket; the manifest is what a restore reconciles against).
const objects = await runQuery(`
  select o.id, o.bucket_id, o.name, o.created_at, o.updated_at, o.metadata
  from storage.objects o
  order by o.bucket_id, o.name
`);
writeFileSync(
  join(outDir, 'storage-manifest.json'),
  JSON.stringify({ objects }, null, 2),
);
manifest.storage_objects = objects.length;

writeFileSync(
  join(outDir, 'manifest.json'),
  JSON.stringify(manifest, null, 2),
);

const totalRows = Object.values(manifest.tables).reduce((a, b) => a + b, 0);
console.log(
  `Backup complete: ${Object.keys(manifest.tables).length} tables, ` +
    `${totalRows} rows, ${objects.length} storage objects -> ${outDir}`,
);
