"use server";

import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { parseRosterCsv } from "@/lib/csv";

/**
 * Stage an uploaded CSV as an import batch. The file is re-parsed here on
 * the server with the exact same code the browser preview used, plus one
 * check the browser cannot do: unit labels that already exist on this
 * association's roster become hard errors.
 *
 * Staging writes ONLY to import_batches / import_rows. No units, owners,
 * or ledger entries are created here — that is the sign-off gate.
 */
export async function stageBatch(
  associationId: string,
  fileName: string,
  csvText: string,
): Promise<{ error: string } | never> {
  const board = await getBoardMembership(associationId);
  if (!board) return { error: "Only board members can import a roster." };

  const { rows, fileErrors } = parseRosterCsv(csvText);
  if (fileErrors.length > 0) {
    return { error: fileErrors.join(" ") };
  }
  if (rows.length === 0) {
    return { error: "No data rows found in that file." };
  }

  const supabase = await createClient();

  const { data: existingUnits } = await supabase
    .from("units")
    .select("unit_label")
    .eq("association_id", associationId);
  const existingLabels = new Set(
    (existingUnits ?? []).map((u) => u.unit_label.toLowerCase()),
  );

  const finalRows = rows.map((r) => {
    const errors = [...r.errors];
    if (r.unitLabel && existingLabels.has(r.unitLabel.toLowerCase())) {
      errors.push(
        `Unit "${r.unitLabel}" already exists on this association's roster.`,
      );
    }
    return { ...r, errors };
  });

  const errorRows = finalRows.filter((r) => r.errors.length > 0).length;
  const warningRows = finalRows.filter((r) => r.warnings.length > 0).length;

  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { data: batch, error: batchError } = await supabase
    .from("import_batches")
    .insert({
      association_id: associationId,
      source: "csv",
      file_name: fileName || null,
      status: "in_review",
      total_rows: finalRows.length,
      error_rows: errorRows,
      warning_rows: warningRows,
      created_by_user_id: user?.id ?? null,
    })
    .select("id")
    .single();

  if (batchError || !batch) {
    return { error: batchError?.message ?? "Could not stage the batch." };
  }

  const { error: rowsError } = await supabase.from("import_rows").insert(
    finalRows.map((r) => ({
      batch_id: batch.id,
      row_number: r.rowNumber,
      unit_label: r.unitLabel,
      owner_name: r.ownerName,
      email: r.email,
      phone: r.phone,
      mailing_address: r.mailingAddress,
      opening_balance: r.openingBalance,
      raw: r.raw,
      errors: r.errors,
      warnings: r.warnings,
    })),
  );

  if (rowsError) {
    return { error: rowsError.message };
  }

  redirect(`/a/${associationId}/import/${batch.id}`);
}
