import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { formatMoney, toNumber } from "@/lib/format";
import type {
  Fund,
  FundBalance,
  FundTransfer,
  ReserveComponent,
  ReserveStatus,
  ReserveStudy,
} from "@/lib/types";
import {
  addComponent,
  createReserveFund,
  createStudy,
  postTransfer,
} from "./actions";

export default async function ReservesPage({
  params,
  searchParams,
}: {
  params: Promise<{ associationId: string }>;
  searchParams: Promise<{ error?: string; notice?: string }>;
}) {
  const { associationId } = await params;
  const { error, notice } = await searchParams;

  const board = await getBoardMembership(associationId);
  if (!board) notFound();

  const supabase = await createClient();

  const { data: statusData } = await supabase
    .from("association_reserve_status")
    .select(
      "association_id, reserve_balance, study_id, study_type, study_date, next_due_date, component_count, required_total, percent_funded, shortfall, underfunded",
    )
    .eq("association_id", associationId)
    .maybeSingle();
  const status = statusData as unknown as ReserveStatus | null;

  const { data: studiesData } = await supabase
    .from("reserve_studies")
    .select(
      "id, association_id, study_type, study_date, next_due_date, prepared_by, document_id, created_at",
    )
    .eq("association_id", associationId)
    .order("study_date", { ascending: false });
  const studies = (studiesData ?? []) as unknown as ReserveStudy[];
  const latestStudy = studies[0] ?? null;

  const { data: componentsData } = latestStudy
    ? await supabase
        .from("reserve_components")
        .select(
          "id, association_id, study_id, name, useful_life_years, remaining_life_years, replacement_cost, required_balance, fund_id, created_at",
        )
        .eq("study_id", latestStudy.id)
        .order("name", { ascending: true })
    : { data: [] };
  const components = (componentsData ?? []) as unknown as ReserveComponent[];

  const { data: fundsData } = await supabase
    .from("funds")
    .select(
      "id, association_id, fund_type, name, parent_fund_id, is_system, created_at",
    )
    .eq("association_id", associationId)
    .order("fund_type", { ascending: true })
    .order("name", { ascending: true });
  const funds = (fundsData ?? []) as unknown as Fund[];
  const reserveFunds = funds.filter((f) => f.fund_type === "reserve");

  // Fund figures here are CASH (fund_cash_balances), and the reserve
  // status view above is cash-based too (migration 24): a board cannot
  // spend billed-but-uncollected money, so the funded picture counts
  // only money that has actually arrived in the reserve funds.
  const { data: balancesData } = await supabase
    .from("fund_cash_balances")
    .select(
      "association_id, fund_id, fund_type, name, parent_fund_id, is_system, balance",
    )
    .eq("association_id", associationId);
  const balanceByFund = new Map(
    ((balancesData ?? []) as unknown as FundBalance[]).map((b) => [
      b.fund_id,
      toNumber(b.balance),
    ]),
  );

  const { data: transfersData } = await supabase
    .from("fund_transfers")
    .select(
      "id, association_id, from_fund_id, to_fund_id, amount, memo, out_of_reserve, created_at",
    )
    .eq("association_id", associationId)
    .order("created_at", { ascending: false })
    .limit(25);
  const transfers = (transfersData ?? []) as unknown as FundTransfer[];
  const fundName = new Map(funds.map((f) => [f.id, f.name]));

  const createStudyBound = createStudy.bind(null, associationId);
  const addComponentBound = addComponent.bind(null, associationId);
  const createFundBound = createReserveFund.bind(null, associationId);
  const postTransferBound = postTransfer.bind(null, associationId);

  const pct = status?.percent_funded;
  const hasStudy = Boolean(status?.study_id);

  return (
    <>
      <h1>Reserves</h1>
      <p className="muted">
        The reserve picture: what the study says each big component needs,
        against the cash the reserve funds actually hold — money that
        has arrived, not just been billed. DuesLedger tracks the
        study — a licensed firm prepares it.
      </p>
      {error ? <div className="notice error">{error}</div> : null}
      {notice ? <div className="notice info">{notice}</div> : null}

      <div className="grid">
        <div className="card fund-card">
          <div className="fund-label">Reserve cash</div>
          <div className="fund-balance">
            {formatMoney(status ? toNumber(status.reserve_balance) : 0)}
          </div>
          <p className="muted small">
            Every reserve fund together, counted from the ledger only
            when the money has actually arrived — never typed in by
            hand.
          </p>
        </div>
        <div className="card fund-card">
          <div className="fund-label">Required by the study</div>
          <div className="fund-balance">
            {hasStudy
              ? formatMoney(toNumber(status?.required_total))
              : "—"}
          </div>
          <p className="muted small">
            {hasStudy
              ? `${status?.component_count ?? 0} component(s) in the latest study.`
              : "No reserve study recorded yet — add one below."}
          </p>
        </div>
        <div className="card fund-card">
          <div className="fund-label">Percent funded</div>
          <div className="fund-balance">
            {pct !== null && pct !== undefined ? `${toNumber(pct)}%` : "—"}
          </div>
          <p className="muted small">
            {hasStudy && (status?.component_count ?? 0) === 0 ? (
              <>
                The study&rsquo;s parts aren&rsquo;t entered yet — add
                them below to see the target.
              </>
            ) : status?.underfunded ? (
              <>
                <span className="badge warn">Underfunded</span>{" "}
                {formatMoney(toNumber(status?.shortfall))} short of the
                study&rsquo;s required balance.
              </>
            ) : hasStudy ? (
              <>
                <span className="badge ok">Funded</span> The reserve holds
                what the study requires.
              </>
            ) : (
              "Record a study to see the funded picture."
            )}
          </p>
        </div>
      </div>

      {latestStudy ? (
        <div className="card">
          <h2>
            Latest study —{" "}
            {latestStudy.study_type === "sirs"
              ? "SIRS"
              : latestStudy.study_type === "traditional"
                ? "Traditional"
                : latestStudy.study_type.replace("_", " ")}
          </h2>
          <p className="muted small">
            Study date {latestStudy.study_date}
            {latestStudy.prepared_by
              ? ` · prepared by ${latestStudy.prepared_by}`
              : ""}
            {latestStudy.next_due_date
              ? ` · next study due ${latestStudy.next_due_date}`
              : ""}
          </p>
          {components.length === 0 ? (
            <p className="muted">
              No components yet — add the roof, paving, and the rest below.
            </p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Component</th>
                  <th>Useful life</th>
                  <th>Remaining</th>
                  <th>Replacement cost</th>
                  <th>Required balance</th>
                  <th>Sub-fund</th>
                </tr>
              </thead>
              <tbody>
                {components.map((c) => (
                  <tr key={c.id}>
                    <td>{c.name}</td>
                    <td>
                      {c.useful_life_years !== null
                        ? `${toNumber(c.useful_life_years)} yrs`
                        : "—"}
                    </td>
                    <td>
                      {c.remaining_life_years !== null
                        ? `${toNumber(c.remaining_life_years)} yrs`
                        : "—"}
                    </td>
                    <td>{formatMoney(c.replacement_cost)}</td>
                    <td>{formatMoney(c.required_balance)}</td>
                    <td>{c.fund_id ? (fundName.get(c.fund_id) ?? "—") : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <h3 style={{ marginBottom: 0 }}>Add a component</h3>
          <form action={addComponentBound}>
            <input type="hidden" name="study_id" value={latestStudy.id} />
            <label>
              Component name
              <input type="text" name="name" required placeholder="Roof" />
            </label>
            <label>
              Useful life (years)
              <input type="number" name="useful_life_years" step="0.5" min="0" />
            </label>
            <label>
              Remaining life (years)
              <input type="number" name="remaining_life_years" step="0.5" min="0" />
            </label>
            <label>
              Replacement cost ($)
              <input type="number" name="replacement_cost" step="0.01" min="0" />
            </label>
            <label>
              Required balance today ($)
              <input
                type="number"
                name="required_balance"
                step="0.01"
                min="0"
                required
              />
            </label>
            <label>
              Track in sub-fund (optional)
              <select name="fund_id" defaultValue="">
                <option value="">— none —</option>
                {reserveFunds.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="btn-row">
              <button className="btn" type="submit">
                Add component
              </button>
            </div>
          </form>
        </div>
      ) : null}

      <div className="card">
        <h2>Record a reserve study</h2>
        <p className="muted small">
          Enter the study exactly as the licensed firm delivered it. The
          app never prepares or adjusts a study itself.
        </p>
        <form action={createStudyBound}>
          <label>
            Study type
            <select name="study_type" defaultValue="traditional">
              <option value="traditional">Traditional reserve study</option>
              <option value="sirs">SIRS (structural integrity)</option>
              <option value="none_recorded">None recorded</option>
            </select>
          </label>
          <label>
            Study date
            <input type="date" name="study_date" required />
          </label>
          <label>
            Next study due
            <input type="date" name="next_due_date" />
          </label>
          <label>
            Prepared by
            <input
              type="text"
              name="prepared_by"
              placeholder="Firm name, as printed on the study"
            />
          </label>
          <div className="btn-row">
            <button className="btn" type="submit">
              Save study
            </button>
          </div>
        </form>
      </div>

      <div className="card">
        <h2>Move money between funds</h2>
        <p className="muted small">
          A transfer is a board act: it is written to the ledger as a
          balanced pair of entries and to the audit log. Moving money{" "}
          <strong>out of reserves into operating</strong> is flagged on
          the transfer and in every treasurer packet.
        </p>
        <form action={postTransferBound}>
          <label>
            From fund
            <select name="from_fund_id" required defaultValue="">
              <option value="" disabled>
                Pick a fund
              </option>
              {funds.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name} —{" "}
                  {formatMoney(balanceByFund.get(f.id) ?? 0)}
                </option>
              ))}
            </select>
          </label>
          <label>
            To fund
            <select name="to_fund_id" required defaultValue="">
              <option value="" disabled>
                Pick a fund
              </option>
              {funds.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Amount ($)
            <input type="number" name="amount" step="0.01" min="0.01" required />
          </label>
          <label>
            Memo (why — it goes in the permanent record)
            <input type="text" name="memo" placeholder="Board vote 2026-01-12: …" />
          </label>
          <div className="btn-row">
            <button className="btn" type="submit">
              Post transfer
            </button>
          </div>
        </form>

        {transfers.length > 0 ? (
          <>
            <h3>Recent transfers</h3>
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>From</th>
                  <th>To</th>
                  <th>Amount</th>
                  <th>Memo</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {transfers.map((t) => (
                  <tr key={t.id}>
                    <td>{t.created_at.slice(0, 10)}</td>
                    <td>{fundName.get(t.from_fund_id) ?? "?"}</td>
                    <td>{fundName.get(t.to_fund_id) ?? "?"}</td>
                    <td>{formatMoney(t.amount)}</td>
                    <td>{t.memo}</td>
                    <td>
                      {t.out_of_reserve ? (
                        <span className="badge warn">Out of reserve</span>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : null}
      </div>

      <div className="card">
        <h2>New reserve sub-fund</h2>
        <p className="muted small">
          Sub-funds (Reserve — Roof, Reserve — Paving) keep component
          money visibly separate while staying inside the reserve total.
        </p>
        <form action={createFundBound}>
          <label>
            Name
            <input type="text" name="name" required placeholder="Reserve — Roof" />
          </label>
          <label>
            Parent fund
            <select name="parent_fund_id" defaultValue="">
              <option value="">— none —</option>
              {reserveFunds.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          </label>
          <div className="btn-row">
            <button className="btn" type="submit">
              Create sub-fund
            </button>
          </div>
        </form>
      </div>
    </>
  );
}
