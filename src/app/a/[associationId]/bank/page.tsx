import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { formatMoney, toNumber } from "@/lib/format";
import type {
  BalanceVerificationRun,
  BankImportBatch,
  BankReconciliationRun,
  BankStatementLine,
  Fund,
  FundBalance,
  FundBalanceCacheRow,
  Payment,
  Unit,
} from "@/lib/types";
import BankImport from "./BankImport";
import {
  autoMatch,
  ignoreLine,
  importLines,
  matchLine,
  refreshCache,
  runReconciliation,
  runVerification,
  unmatchLine,
} from "./actions";

interface ExpenseEntry {
  id: string;
  amount: number;
  memo: string;
  created_at: string;
}

export default async function BankPage({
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

  const { data: fundsData } = await supabase
    .from("funds")
    .select("id, association_id, fund_type, name, parent_fund_id, is_system, created_at")
    .eq("association_id", associationId)
    .order("fund_type", { ascending: true })
    .order("name", { ascending: true });
  const funds = (fundsData ?? []) as unknown as Fund[];

  // The figure a bank statement is checked against is CASH
  // (fund_cash_balances): money that actually arrived minus money
  // that actually went out. Billed-but-uncollected dues are not in
  // the bank, so they are not in this column either. The saved-balance
  // cache and the verification run use the same cash rule (migration
  // 24), so "agrees" means all three tell the same cash story.
  const { data: balancesData } = await supabase
    .from("fund_cash_balances")
    .select("association_id, fund_id, fund_type, name, parent_fund_id, is_system, balance")
    .eq("association_id", associationId);
  const cashByFund = new Map(
    ((balancesData ?? []) as unknown as FundBalance[]).map((b) => [
      b.fund_id,
      toNumber(b.balance),
    ]),
  );

  const { data: cacheData } = await supabase
    .from("fund_balance_cache")
    .select("fund_id, association_id, cached_balance, refreshed_at")
    .eq("association_id", associationId);
  const cacheByFund = new Map(
    ((cacheData ?? []) as unknown as FundBalanceCacheRow[]).map((c) => [
      c.fund_id,
      c,
    ]),
  );

  const { data: verData } = await supabase
    .from("balance_verification_runs")
    .select("id, association_id, status, funds_checked, funds_mismatched, details, created_at")
    .eq("association_id", associationId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const lastVerification = verData as unknown as BalanceVerificationRun | null;

  const { data: batchesData } = await supabase
    .from("bank_import_batches")
    .select("id, association_id, source, file_name, line_count, total_in, total_out, created_at")
    .eq("association_id", associationId)
    .order("created_at", { ascending: false })
    .limit(5);
  const batches = (batchesData ?? []) as unknown as BankImportBatch[];

  const { data: linesData } = await supabase
    .from("bank_statement_lines")
    .select(
      "id, association_id, import_batch_id, posted_date, description, amount, external_ref, status, match_method, matched_payment_id, matched_ledger_entry_id, matched_at, note, created_at",
    )
    .eq("association_id", associationId)
    .order("posted_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(200);
  const lines = (linesData ?? []) as unknown as BankStatementLine[];
  const matchedPaymentIds = new Set(
    lines.map((l) => l.matched_payment_id).filter(Boolean) as string[],
  );
  const matchedEntryIds = new Set(
    lines.map((l) => l.matched_ledger_entry_id).filter(Boolean) as string[],
  );

  const { data: paymentsData } = await supabase
    .from("payments")
    .select(
      "id, association_id, unit_id, amount, processing_fee, received_at, created_at",
    )
    .eq("association_id", associationId)
    .eq("status", "succeeded")
    .order("created_at", { ascending: false })
    .limit(100);
  const payments = ((paymentsData ?? []) as unknown as Payment[]).filter(
    (p) => !matchedPaymentIds.has(p.id),
  );

  const { data: expensesData } = await supabase
    .from("ledger_entries")
    .select("id, amount, memo, created_at")
    .eq("association_id", associationId)
    .eq("entry_type", "expense")
    .order("created_at", { ascending: false })
    .limit(100);
  const expenses = ((expensesData ?? []) as unknown as ExpenseEntry[]).filter(
    (e) => !matchedEntryIds.has(e.id),
  );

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

  const { data: runsData } = await supabase
    .from("bank_reconciliation_runs")
    .select(
      "id, association_id, period_from, period_to, statement_in, statement_out, lines_total, lines_matched, lines_ignored, lines_unmatched, status, created_at",
    )
    .eq("association_id", associationId)
    .order("created_at", { ascending: false })
    .limit(10);
  const runs = (runsData ?? []) as unknown as BankReconciliationRun[];

  const importBound = importLines.bind(null, associationId);
  const autoMatchBound = autoMatch.bind(null, associationId);
  const matchBound = matchLine.bind(null, associationId);
  const unmatchBound = unmatchLine.bind(null, associationId);
  const ignoreBound = ignoreLine.bind(null, associationId);
  const runBound = runReconciliation.bind(null, associationId);
  const refreshBound = refreshCache.bind(null, associationId);
  const verifyBound = runVerification.bind(null, associationId);

  const unmatchedCount = lines.filter((l) => l.status === "unmatched").length;

  return (
    <>
      <h1>Bank reconciliation</h1>
      <p className="muted">
        The bank&rsquo;s story, line by line, against the books. Anything
        the bank shows that the ledger cannot explain — or the other way
        around — stays flagged here and in the treasurer packet until a
        board member resolves it.
      </p>
      {error ? <div className="notice error">{error}</div> : null}
      {notice ? <div className="notice info">{notice}</div> : null}

      <div className="card">
        <h2>Balances: bank statement vs. the books</h2>
        <p className="muted small">
          Cash balances are always derived from the immutable ledger —
          money that actually arrived minus money that actually went
          out. The saved balance is a copy kept for speed. A
          verification run works every fund out again from the ledger
          itself and flags any saved balance that no longer matches.
          The ledger wins, always.
        </p>
        <table>
          <thead>
            <tr>
              <th>Fund</th>
              <th>Cash balance</th>
              <th>Saved balance</th>
              <th>Last checked</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {funds.map((f) => {
              const cash = cashByFund.get(f.id) ?? 0;
              const cache = cacheByFund.get(f.id);
              const differs =
                cache !== undefined &&
                Math.abs(toNumber(cache.cached_balance) - cash) > 0.001;
              return (
                <tr key={f.id} className={differs ? "row-error" : undefined}>
                  <td>{f.name}</td>
                  <td>{formatMoney(cash)}</td>
                  <td>
                    {cache ? (
                      formatMoney(cache.cached_balance)
                    ) : (
                      <span className="muted">not saved yet</span>
                    )}
                  </td>
                  <td>
                    {cache
                      ? new Date(cache.refreshed_at).toLocaleString("en-US", {
                          timeZoneName: "short",
                        })
                      : "—"}
                  </td>
                  <td>
                    {differs ? (
                      <span className="badge error">Saved balance disagrees</span>
                    ) : cache ? (
                      <span className="badge ok">Agrees</span>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {lastVerification ? (
          <p className="small">
            Last verification:{" "}
            <span
              className={
                lastVerification.status === "matched"
                  ? "badge ok"
                  : "badge error"
              }
            >
              {lastVerification.status}
            </span>{" "}
            · {lastVerification.funds_checked} fund(s) checked,{" "}
            {lastVerification.funds_mismatched} mismatched ·{" "}
            {lastVerification.created_at
              ? new Date(lastVerification.created_at).toLocaleString(
                  "en-US",
                  { timeZoneName: "short" },
                )
              : ""}
          </p>
        ) : (
          <p className="muted small">No verification run yet.</p>
        )}
        <div className="btn-row">
          <form action={refreshBound}>
            <button className="btn secondary" type="submit">
              Update saved balances from the books
            </button>
          </form>
          <form action={verifyBound}>
            <button className="btn" type="submit">
              Check the balances against the books
            </button>
          </form>
        </div>
      </div>

      <div className="card">
        <h2>Import a bank statement</h2>
        <BankImport importAction={importBound} />
        {batches.length > 0 ? (
          <>
            <h3>Recent imports</h3>
            <table>
              <thead>
                <tr>
                  <th>File</th>
                  <th>Lines</th>
                  <th>In</th>
                  <th>Out</th>
                  <th>Imported</th>
                </tr>
              </thead>
              <tbody>
                {batches.map((b) => (
                  <tr key={b.id}>
                    <td>{b.file_name ?? "—"}</td>
                    <td>{b.line_count}</td>
                    <td>{formatMoney(b.total_in)}</td>
                    <td>{formatMoney(b.total_out)}</td>
                    <td>{b.created_at.slice(0, 10)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : null}
      </div>

      <div className="card">
        <h2>
          Statement lines{" "}
          {unmatchedCount > 0 ? (
            <span className="badge warn">{unmatchedCount} unexplained</span>
          ) : null}
        </h2>
        {lines.length === 0 ? (
          <p className="muted">No statement lines imported yet.</p>
        ) : (
          <>
            <form action={autoMatchBound}>
              <div className="btn-row" style={{ marginTop: 0 }}>
                <button className="btn" type="submit">
                  Auto-match unmatched lines
                </button>
              </div>
            </form>
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Description</th>
                  <th>Amount</th>
                  <th>Status</th>
                  <th>Resolve</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l) => (
                  <tr key={l.id}>
                    <td>{l.posted_date}</td>
                    <td>
                      {l.description}
                      {l.note ? (
                        <div className="muted small">{l.note}</div>
                      ) : null}
                    </td>
                    <td>{formatMoney(l.amount)}</td>
                    <td>
                      {l.status === "matched" ? (
                        <span className="badge ok">
                          matched{l.match_method ? ` (${l.match_method})` : ""}
                        </span>
                      ) : l.status === "ignored" ? (
                        <span className="badge">set aside</span>
                      ) : (
                        <span className="badge warn">unexplained</span>
                      )}
                    </td>
                    <td>
                      {l.status === "unmatched" ? (
                        <>
                          <form action={matchBound}>
                            <input type="hidden" name="line_id" value={l.id} />
                            <select name="target" required defaultValue="">
                              <option value="" disabled>
                                Match to…
                              </option>
                              {payments.map((p) => (
                                <option key={p.id} value={`payment:${p.id}`}>
                                  Payment{" "}
                                  {formatMoney(
                                    toNumber(p.amount) -
                                      toNumber(p.processing_fee),
                                  )}{" "}
                                  · {unitLabel.get(p.unit_id) ?? "unit"} ·{" "}
                                  {(p.received_at ?? p.created_at).slice(0, 10)}
                                </option>
                              ))}
                              {expenses.map((e) => (
                                <option key={e.id} value={`entry:${e.id}`}>
                                  Expense {formatMoney(e.amount)} · {e.memo} ·{" "}
                                  {e.created_at.slice(0, 10)}
                                </option>
                              ))}
                            </select>
                            <button className="btn secondary" type="submit">
                              Match
                            </button>
                          </form>
                          <form action={ignoreBound}>
                            <input type="hidden" name="line_id" value={l.id} />
                            <input
                              type="text"
                              name="note"
                              placeholder="Why is this expected? (bank fee, …)"
                            />
                            <button className="btn secondary" type="submit">
                              Set aside
                            </button>
                          </form>
                        </>
                      ) : l.status === "matched" ? (
                        <form action={unmatchBound}>
                          <input type="hidden" name="line_id" value={l.id} />
                          <button className="btn secondary" type="submit">
                            Unmatch
                          </button>
                        </form>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>

      <div className="card">
        <h2>Run a reconciliation</h2>
        <p className="muted small">
          Leave the dates blank to reconcile everything imported so far.
          A run is <strong>matched</strong> only when nothing is left
          hanging on either side.
        </p>
        <form action={runBound}>
          <label>
            From
            <input type="date" name="period_from" />
          </label>
          <label>
            To
            <input type="date" name="period_to" />
          </label>
          <div className="btn-row">
            <button className="btn" type="submit">
              Run bank reconciliation
            </button>
          </div>
        </form>
        {runs.length > 0 ? (
          <>
            <h3>Past runs</h3>
            <table>
              <thead>
                <tr>
                  <th>Run at</th>
                  <th>Period</th>
                  <th>In</th>
                  <th>Out</th>
                  <th>Matched</th>
                  <th>Set aside</th>
                  <th>Unexplained</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={r.id}>
                    <td>
                      {new Date(r.created_at).toLocaleString("en-US", {
                        timeZoneName: "short",
                      })}
                    </td>
                    <td>
                      {r.period_from ?? "…"} → {r.period_to ?? "…"}
                    </td>
                    <td>{formatMoney(r.statement_in)}</td>
                    <td>{formatMoney(r.statement_out)}</td>
                    <td>{r.lines_matched}</td>
                    <td>{r.lines_ignored}</td>
                    <td>{r.lines_unmatched}</td>
                    <td>
                      <span
                        className={
                          r.status === "matched" ? "badge ok" : "badge error"
                        }
                      >
                        {r.status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : null}
      </div>
    </>
  );
}
