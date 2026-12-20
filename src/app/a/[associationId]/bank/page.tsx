import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { formatMoney, toNumber } from "@/lib/format";
import { naturalUnitCompare } from "@/lib/units";
import type {
  BalanceVerificationRun,
  BankImportBatch,
  BankLineMatchState,
  BankReconciliationRun,
  BankStatementLine,
  BankStatementLineMatch,
  Fund,
  FundBalance,
  FundBalanceCacheRow,
  Payment,
  Unit,
} from "@/lib/types";
import BankImport from "./BankImport";
import LineMatcher, { type MatchCandidate } from "./LineMatcher";
import {
  addBankLineMatches,
  autoMatch,
  ignoreLine,
  importLines,
  refreshCache,
  removeBankLineMatch,
  runReconciliation,
  runVerification,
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

  // Matches are rows of their own since migration 25: a line can be
  // explained by several payments (a bundled deposit) or several
  // expenses, and a payment/expense can be claimed by only one line.
  const { data: matchesData } = await supabase
    .from("bank_statement_line_matches")
    .select(
      "id, association_id, statement_line_id, payment_id, ledger_entry_id, match_method, matched_by_user_id, created_at",
    )
    .eq("association_id", associationId)
    .order("created_at", { ascending: true });
  const matches = (matchesData ?? []) as unknown as BankStatementLineMatch[];
  const matchesByLine = new Map<string, BankStatementLineMatch[]>();
  for (const m of matches) {
    const arr = matchesByLine.get(m.statement_line_id) ?? [];
    arr.push(m);
    matchesByLine.set(m.statement_line_id, arr);
  }
  const claimedPaymentIds = new Set(
    matches.map((m) => m.payment_id).filter(Boolean) as string[],
  );
  const claimedEntryIds = new Set(
    matches.map((m) => m.ledger_entry_id).filter(Boolean) as string[],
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
  const allPayments = (paymentsData ?? []) as unknown as Payment[];
  const paymentById = new Map(allPayments.map((p) => [p.id, p]));
  const payments = allPayments.filter((p) => !claimedPaymentIds.has(p.id));

  const { data: expensesData } = await supabase
    .from("ledger_entries")
    .select("id, amount, memo, created_at")
    .eq("association_id", associationId)
    .eq("entry_type", "expense")
    .order("created_at", { ascending: false })
    .limit(100);
  const allExpenses = (expensesData ?? []) as unknown as ExpenseEntry[];
  const expenseById = new Map(allExpenses.map((e) => [e.id, e]));
  const expenses = allExpenses.filter((e) => !claimedEntryIds.has(e.id));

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

  // Derived match state — the same derivation the database uses
  // (bank_line_match_state, migration 25): a payment counts at its
  // net (amount - fee), an expense at its signed amount; a line is
  // matched when its matches add up to the line amount, partly
  // matched when they add up to something but not the line.
  const matchAmountOf = (m: BankStatementLineMatch): number => {
    if (m.payment_id) {
      const p = paymentById.get(m.payment_id);
      return p ? toNumber(p.amount) - toNumber(p.processing_fee) : 0;
    }
    const e = m.ledger_entry_id ? expenseById.get(m.ledger_entry_id) : undefined;
    return e ? toNumber(e.amount) : 0;
  };
  const matchedAmountByLine = new Map<string, number>();
  for (const m of matches) {
    matchedAmountByLine.set(
      m.statement_line_id,
      (matchedAmountByLine.get(m.statement_line_id) ?? 0) + matchAmountOf(m),
    );
  }
  const lineState = (l: BankStatementLine): BankLineMatchState => {
    if (l.status === "ignored") return "ignored";
    const matched = matchedAmountByLine.get(l.id) ?? 0;
    if (Math.abs(matched - toNumber(l.amount)) < 0.005) return "matched";
    if (Math.abs(matched) >= 0.005) return "partly_matched";
    return "unmatched";
  };
  const matchLabel = (m: BankStatementLineMatch): string => {
    if (m.payment_id) {
      const p = paymentById.get(m.payment_id);
      if (!p) return "Payment (no longer on the recent list)";
      return (
        `Payment ${formatMoney(toNumber(p.amount) - toNumber(p.processing_fee))}` +
        ` · ${unitLabel.get(p.unit_id) ?? "unit"}` +
        ` · ${(p.received_at ?? p.created_at).slice(0, 10)}`
      );
    }
    const e = m.ledger_entry_id ? expenseById.get(m.ledger_entry_id) : undefined;
    if (!e) return "Expense (no longer on the recent list)";
    return `Expense ${formatMoney(e.amount)} · ${e.memo} · ${e.created_at.slice(0, 10)}`;
  };
  // Display order only, for the already-matched list inside the
  // <details> collapse: natural unit order (1, 2, 3 … not 1, 10, 11),
  // the same order the candidates below use. Expense matches carry
  // no unit label and keep their relative order. Matching itself —
  // what is claimed by what — is untouched.
  const matchUnitLabel = (m: BankStatementLineMatch): string => {
    if (!m.payment_id) return "";
    const p = paymentById.get(m.payment_id);
    return p ? (unitLabel.get(p.unit_id) ?? "") : "";
  };
  const sortedLineMatches = (ms: BankStatementLineMatch[]) =>
    [...ms].sort((a, b) =>
      naturalUnitCompare(matchUnitLabel(a), matchUnitLabel(b)),
    );
  // Order only — who is eligible never changes here. The line&rsquo;s
  // own month comes first (a December deposit is almost always
  // December checks); within a group, payments run in natural unit
  // order (1, 2, 3 … not 1, 10, 11) so a treasurer can tick down the
  // roster, then by date and amount. Expenses: the line&rsquo;s month
  // first, then by date.
  const candidatesFor = (l: BankStatementLine): MatchCandidate[] => {
    const lineMonth = l.posted_date.slice(0, 7);
    const monthGroup = (date: string) =>
      date.slice(0, 7) === lineMonth ? 0 : 1;
    if (toNumber(l.amount) > 0) {
      return [...payments]
        .sort((a, b) => {
          const dateA = (a.received_at ?? a.created_at).slice(0, 10);
          const dateB = (b.received_at ?? b.created_at).slice(0, 10);
          const byGroup = monthGroup(dateA) - monthGroup(dateB);
          if (byGroup !== 0) return byGroup;
          const byUnit = naturalUnitCompare(
            unitLabel.get(a.unit_id) ?? "",
            unitLabel.get(b.unit_id) ?? "",
          );
          if (byUnit !== 0) return byUnit;
          if (dateA !== dateB) return dateA < dateB ? -1 : 1;
          return (
            toNumber(a.amount) -
            toNumber(a.processing_fee) -
            (toNumber(b.amount) - toNumber(b.processing_fee))
          );
        })
        .map((p) => {
          const date = (p.received_at ?? p.created_at).slice(0, 10);
          return {
            id: p.id,
            kind: "payment" as const,
            label:
              `Payment ${formatMoney(toNumber(p.amount) - toNumber(p.processing_fee))}` +
              ` · ${unitLabel.get(p.unit_id) ?? "unit"} · ` +
              date,
            amount: toNumber(p.amount) - toNumber(p.processing_fee),
            earlier: monthGroup(date) === 1,
          };
        });
    }
    return [...expenses]
      .sort((a, b) => {
        const dateA = a.created_at.slice(0, 10);
        const dateB = b.created_at.slice(0, 10);
        const byGroup = monthGroup(dateA) - monthGroup(dateB);
        if (byGroup !== 0) return byGroup;
        if (dateA !== dateB) return dateA < dateB ? -1 : 1;
        return toNumber(a.amount) - toNumber(b.amount);
      })
      .map((e) => {
        const date = e.created_at.slice(0, 10);
        return {
          id: e.id,
          kind: "entry" as const,
          label: `Expense ${formatMoney(e.amount)} · ${e.memo} · ${date}`,
          amount: toNumber(e.amount),
          earlier: monthGroup(date) === 1,
        };
      });
  };

  const importBound = importLines.bind(null, associationId);
  const autoMatchBound = autoMatch.bind(null, associationId);
  const addMatchesBound = addBankLineMatches.bind(null, associationId);
  const removeMatchBound = removeBankLineMatch.bind(null, associationId);
  const ignoreBound = ignoreLine.bind(null, associationId);
  const runBound = runReconciliation.bind(null, associationId);
  const refreshBound = refreshCache.bind(null, associationId);
  const verifyBound = runVerification.bind(null, associationId);

  const unmatchedCount = lines.filter((l) => {
    const s = lineState(l);
    return s === "unmatched" || s === "partly_matched";
  }).length;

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
                {lines.map((l) => {
                  const state = lineState(l);
                  const lineMatches = matchesByLine.get(l.id) ?? [];
                  const matchedAmount = matchedAmountByLine.get(l.id) ?? 0;
                  const paymentMatchCount = lineMatches.filter(
                    (m) => m.payment_id,
                  ).length;
                  const entryMatchCount =
                    lineMatches.length - paymentMatchCount;
                  const matchSummaryParts: string[] = [];
                  if (paymentMatchCount > 0)
                    matchSummaryParts.push(
                      `${paymentMatchCount} payment${paymentMatchCount === 1 ? "" : "s"} matched`,
                    );
                  if (entryMatchCount > 0)
                    matchSummaryParts.push(
                      `${entryMatchCount} expense${entryMatchCount === 1 ? "" : "s"} matched`,
                    );
                  const matchSummary = `${matchSummaryParts.join(" · ")} — ${formatMoney(Math.abs(matchedAmount))}`;
                  return (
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
                        {state === "matched" ? (
                          <span className="badge ok">matched</span>
                        ) : state === "ignored" ? (
                          <span className="badge">set aside</span>
                        ) : state === "partly_matched" ? (
                          <>
                            <span className="badge warn">partly matched</span>
                            <div className="muted small">
                              {formatMoney(matchedAmount)} of{" "}
                              {formatMoney(l.amount)} explained
                            </div>
                          </>
                        ) : (
                          <span className="badge warn">unexplained</span>
                        )}
                      </td>
                      <td>
                        {state === "ignored" ? null : (
                          <>
                            {lineMatches.length > 0 ? (
                              <details open={lineMatches.length <= 3}>
                                <summary>{matchSummary}</summary>
                                {sortedLineMatches(lineMatches).map((m) => (
                                  <form key={m.id} action={removeMatchBound}>
                                    <span className="small">
                                      {matchLabel(m)}
                                      {m.match_method === "auto"
                                        ? " · auto-matched"
                                        : ""}
                                    </span>{" "}
                                    <input
                                      type="hidden"
                                      name="match_id"
                                      value={m.id}
                                    />
                                    <button
                                      className="btn secondary"
                                      type="submit"
                                    >
                                      Remove
                                    </button>
                                  </form>
                                ))}
                              </details>
                            ) : null}
                            {state !== "matched" ? (
                              <LineMatcher
                                lineId={l.id}
                                lineAmount={toNumber(l.amount)}
                                alreadyMatched={matchedAmount}
                                candidates={candidatesFor(l)}
                                addAction={addMatchesBound}
                              />
                            ) : null}
                            {state === "unmatched" ? (
                              <form action={ignoreBound}>
                                <input
                                  type="hidden"
                                  name="line_id"
                                  value={l.id}
                                />
                                <input
                                  type="text"
                                  name="note"
                                  placeholder="Why is this expected? (bank fee, …)"
                                />
                                <button
                                  className="btn secondary"
                                  type="submit"
                                >
                                  Set aside
                                </button>
                              </form>
                            ) : null}
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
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
