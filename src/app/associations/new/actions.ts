"use server";

import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import type { AssociationType } from "@/lib/types";

export async function createAssociation(formData: FormData) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const legalName = String(formData.get("legal_name") ?? "").trim();
  const displayName = String(formData.get("display_name") ?? "").trim();
  if (!legalName) {
    redirect("/associations/new?error=" + encodeURIComponent("Legal name is required."));
  }

  const fiscalMonth = Number(formData.get("fiscal_year_start_month") ?? 1);

  const { data, error } = await supabase.rpc("create_association", {
    p_legal_name: legalName,
    p_display_name: displayName || legalName,
    p_association_type: (String(
      formData.get("association_type") ?? "condo",
    ) as AssociationType),
    p_address_line: String(formData.get("address_line") ?? "") || null,
    p_city: String(formData.get("city") ?? "") || null,
    p_state: String(formData.get("state") ?? "") || null,
    p_zip: String(formData.get("zip") ?? "") || null,
    p_fiscal_year_start_month:
      Number.isInteger(fiscalMonth) && fiscalMonth >= 1 && fiscalMonth <= 12
        ? fiscalMonth
        : 1,
  });

  if (error) {
    redirect(
      "/associations/new?error=" + encodeURIComponent(error.message),
    );
  }

  redirect(`/a/${data}`);
}
