import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { getChargeBalances, periodLabel } from "@/lib/charges";
import { formatMoney } from "@/lib/format";
import { naturalUnitCompare } from "@/lib/units";
import type { Charge, Owner, Unit } from "@/lib/types";
import PrintButton from "./PrintButton";

// The print pack: statements (and late notices, where one applies)
// for the owners the board flagged "no email — paper only" on the
// People page. One owner per sheet, envelope-ready: print the whole
// batch (or save it as one PDF), fold, stuff, mail. Every figure
// comes from getChargeBalances — the same per-charge balance the
// Dues page, Who's behind, and the owner's own pay page show — so a
// paper statement can never disagree with the books.

export default async function PrintPackPage({
  params,
}: {
  params: Promise<{ associationId: string }>;
}) {
  const { associationId } = await params;
  const board = await getBoardMembership(associationId);
  if (!board) notFound();

  const supabase = await createClient();
  const today = new Date().toISOString().slice(0, 10);
  const todayLabel = new Date().toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
  });

  const { data: assocData } = await supabase
    .from("associations")
    .select("legal_name, display_name, address_line, city, state, zip")
    .eq("id", associationId)
    .maybeSingle();
  const assoc = assocData as {
    legal_name: string;
    display_name: string;
    address_line: string | null;
    city: string | null;
    state: string | null;
    zip: string | null;
  } | null;
  const assocAddress = [
    assoc?.address_line,
    [assoc?.city, assoc?.state].filter(Boolean).join(", ") +
      (assoc?.zip ? ` ${assoc.zip}` : ""),
  ]
    .filter((line) => line && line.trim() !== "")
    .join("\n");

  const { data: ownersData } = await supabase
    .from("owners")
    .select(
      "id, association_id, unit_id, display_name, email, phone, mailing_address, ownership_start, ownership_end, paper_only",
    )
    .eq("association_id", associationId)
    .eq("paper_only", true)
    .is("ownership_end", null);
  const paperOwners = (ownersData ?? []) as unknown as Owner[];

  const { data: unitsData } = await supabase
    .from("units")
    .select("id, unit_label")
    .eq("association_id", associationId);
  const unitLabel = new Map(
    ((unitsData ?? []) as Pick<Unit, "id" | "unit_label">[]).map((u) => [
      u.id,
      u.unit_label,
    ]),
  );
  paperOwners.sort((a, b) =>
    naturalUnitCompare(
      unitLabel.get(a.unit_id) ?? "",
      unitLabel.get(b.unit_id) ?? "",
    ),
  );

  const sheets = await Promise.all(
    paperOwners.map(async (owner) => {
      const { data: chargesData } = await supabase
        .from("charges")
        .select(
          "id, association_id, unit_id, schedule_id, period, due_date, amount, operating_portion, reserve_portion, status, created_at",
        )
        .eq("unit_id", owner.unit_id)
        .in("status", ["open", "partially_paid"])
        .order("due_date", { ascending: true });
      const charges = (chargesData ?? []) as unknown as Charge[];
      const balances = await getChargeBalances(supabase, charges);
      const rows = charges
        .map((c) => ({
          charge: c,
          fees: balances.get(c.id)?.fees ?? 0,
          owed: balances.get(c.id)?.balance ?? 0,
        }))
        .filter((r) => r.owed > 0);
      const total = rows.reduce((s, r) => s + r.owed, 0);
      const pastDue = rows.some((r) => r.charge.due_date < today);
      return { owner, rows, total, pastDue };
    }),
  );

  return (
    <>
      <div className="no-print">
        <h1>Print pack for owners without email</h1>
        <p className="muted">
          One printed statement for each owner flagged{" "}
          <strong>“No email — paper only”</strong> on the People page —
          and a late notice on the sheet where a payment is past due.
          Print the whole batch (or save it as one PDF), fold each
          sheet into an envelope, and mail. The numbers are the same
          ones the Dues page shows.
        </p>
        {sheets.length > 0 ? (
          <div className="btn-row">
            <PrintButton />
            <Link className="btn secondary" href={`/a/${associationId}/roster`}>
              Back to People
            </Link>
          </div>
        ) : null}
      </div>

      {sheets.length === 0 ? (
        <div className="card">
          <h2 style={{ marginTop: 0 }}>Nobody is flagged for paper yet</h2>
          <p className="muted">
            When an owner has no email, open{" "}
            <Link href={`/a/${associationId}/roster`}>People</Link>, tap{" "}
            <strong>Edit</strong> on their row, and check{" "}
            <strong>“No email — paper only.”</strong> Their statement
            will appear here, ready to print.
          </p>
        </div>
      ) : null}

      {sheets.map(({ owner, rows, total, pastDue }) => (
        <section className="print-sheet" key={owner.id}>
          <p style={{ margin: 0 }}>
            <strong>{assoc?.legal_name}</strong>
            {assocAddress ? (
              <>
                <br />
                <span style={{ whiteSpace: "pre-line" }}>{assocAddress}</span>
              </>
            ) : null}
          </p>
          <p style={{ marginTop: "1.25rem" }}>
            {owner.display_name}
            <br />
            {owner.mailing_address ? (
              <span style={{ whiteSpace: "pre-line" }}>
                {owner.mailing_address}
              </span>
            ) : (
              <>Unit {unitLabel.get(owner.unit_id) ?? ""}</>
            )}
          </p>

          <h2 style={{ marginTop: "1.5rem" }}>
            Statement — Unit {unitLabel.get(owner.unit_id) ?? ""}
          </h2>
          <p className="small muted">{todayLabel}</p>

          {rows.length === 0 ? (
            <p>
              Good news: nothing is owed on this unit right now. Thank
              you.
            </p>
          ) : (
            <>
              <table>
                <thead>
                  <tr>
                    <th>For</th>
                    <th>Due date</th>
                    <th>Dues</th>
                    <th>Late fee</th>
                    <th>Still owed</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(({ charge, fees, owed }) => (
                    <tr key={charge.id}>
                      <td>{periodLabel(charge.period)}</td>
                      <td>
                        {new Date(
                          `${charge.due_date}T12:00:00`,
                        ).toLocaleDateString("en-US")}
                      </td>
                      <td>{formatMoney(charge.amount)}</td>
                      <td>{fees > 0 ? formatMoney(fees) : "—"}</td>
                      <td>{formatMoney(owed)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p>
                <strong>Total still owed: {formatMoney(total)}</strong>
              </p>
              {pastDue ? (
                <p>
                  <strong>Please note:</strong> part of this amount is
                  past due. Please mail your payment this week so no
                  further late fee is added. If you have already paid,
                  please disregard this notice — and thank you.
                </p>
              ) : null}
              <p>
                To pay by check: make it payable to{" "}
                <strong>{assoc?.legal_name}</strong> and mail it to the
                association address at the top of this statement. Write
                your unit number on the check. Thank you.
              </p>
            </>
          )}
        </section>
      ))}
    </>
  );
}
