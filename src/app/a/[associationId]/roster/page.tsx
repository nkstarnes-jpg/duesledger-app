import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { formatMoney, toNumber } from "@/lib/format";
import { naturalUnitCompare } from "@/lib/units";
import type { Owner, Unit, UnitBalance } from "@/lib/types";
import {
  addOwner,
  addUnit,
  endOwnership,
  inviteOwners,
  markCheckReceived,
  resendOwnerInvite,
  updateOwner,
} from "./actions";

export default async function RosterPage({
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

  const { data: unitsData } = await supabase
    .from("units")
    .select("id, association_id, unit_label, building, dues_amount_override, created_at")
    .eq("association_id", associationId);
  const units = ((unitsData ?? []) as Unit[]).sort((x, y) =>
    naturalUnitCompare(x.unit_label, y.unit_label),
  );

  const { data: ownersData } = await supabase
    .from("owners")
    .select(
      "id, association_id, unit_id, display_name, email, phone, mailing_address, ownership_start, ownership_end, paper_only, portal_user_id, invited_at",
    )
    .eq("association_id", associationId)
    .is("ownership_end", null)
    .order("display_name", { ascending: true });
  const owners = (ownersData ?? []) as Owner[];
  const ownerByUnit = new Map(owners.map((o) => [o.unit_id, o]));

  const { data: balancesData } = await supabase
    .from("unit_balances")
    .select("association_id, unit_id, unit_label, balance")
    .eq("association_id", associationId);
  const balanceByUnit = new Map(
    ((balancesData ?? []) as unknown as UnitBalance[]).map((b) => [
      b.unit_id,
      toNumber(b.balance),
    ]),
  );

  const addUnitBound = addUnit.bind(null, associationId);
  const addOwnerBound = addOwner.bind(null, associationId);
  const updateOwnerBound = updateOwner.bind(null, associationId);
  const endOwnershipBound = endOwnership.bind(null, associationId);
  const checkBound = markCheckReceived.bind(null, associationId);
  const inviteBound = inviteOwners.bind(null, associationId);
  const resendBound = resendOwnerInvite.bind(null, associationId);
  const today = new Date().toISOString().slice(0, 10);

  // The invite buckets, counted with the same tests invite_owners
  // uses (migration 28): an owner still to invite has an email, is
  // not paper-only, has not signed in, and has no invite stamp yet.
  // The bulk button below and the setup wizard's final step send
  // the same set — this count is what the button promises.
  const toInvite = owners.filter(
    (o) =>
      !o.portal_user_id &&
      o.email &&
      o.email.trim() !== "" &&
      !o.paper_only &&
      !o.invited_at,
  ).length;
  const noEmailOwners = owners.filter(
    (o) => !o.portal_user_id && (!o.email || o.email.trim() === ""),
  ).length;

  return (
    <>
      <h1>People</h1>
      <p className="muted">
        Units and their current owners. Balances come from the ledger and
        cannot be edited here — a wrong balance is fixed with a correction
        entry, never by typing over it.
      </p>
      {error ? <div className="notice error">{error}</div> : null}
      {notice ? <div className="notice info">{notice}</div> : null}

      <div className="card">
        <h2>Invite owners</h2>
        {toInvite > 0 ? (
          <>
            <p className="muted">
              Email each owner who has not signed in yet, with how to
              see their balance and pay online: sign in at
              www.duesledger.com with the email address on their record,
              then tap the card that asks if their unit is theirs. An
              owner is never invited twice by this button — to send
              one again, use the resend in their Edit panel below.
            </p>
            <div className="btn-row">
              <form action={inviteBound}>
                <button className="btn" type="submit">
                  Invite {toInvite} owner{toInvite === 1 ? "" : "s"}
                </button>
              </form>
            </div>
            {noEmailOwners > 0 ? (
              <p className="small muted">
                {noEmailOwners} owner{noEmailOwners === 1 ? " has" : "s have"}{" "}
                no email on file — they keep getting paper statements.
              </p>
            ) : null}
          </>
        ) : (
          <p className="muted">
            Every owner with an email on file has been invited or has
            already signed in.
            {noEmailOwners > 0
              ? ` ${noEmailOwners} owner${noEmailOwners === 1 ? " has" : "s have"} no email on file — they keep getting paper statements.`
              : ""}{" "}
            To send one owner&rsquo;s invite again, use the resend in
            their Edit panel below.
          </p>
        )}
      </div>

      <div className="card">
        <table>
          <thead>
            <tr>
              <th>Unit</th>
              <th>Current owner</th>
              <th>Email</th>
              <th>Phone</th>
              <th>Balance owed</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {units.map((unit) => {
              const owner = ownerByUnit.get(unit.id);
              const balance = balanceByUnit.get(unit.id) ?? 0;
              return (
                <tr key={unit.id}>
                  <td>
                    <strong>{unit.unit_label}</strong>
                    {unit.building ? (
                      <span className="muted small"> · {unit.building}</span>
                    ) : null}
                  </td>
                  <td>
                    {owner ? owner.display_name : <span className="muted">—</span>}
                    {owner?.paper_only ? (
                      <span className="badge warn" style={{ marginLeft: "0.5rem" }}>
                        Paper only
                      </span>
                    ) : null}
                    {owner?.invited_at && !owner?.portal_user_id ? (
                      <span className="badge" style={{ marginLeft: "0.5rem" }}>
                        Invite sent
                      </span>
                    ) : null}
                  </td>
                  <td>{owner?.email ?? <span className="muted">—</span>}</td>
                  <td>{owner?.phone ?? <span className="muted">—</span>}</td>
                  <td>{formatMoney(balance)}</td>
                  <td>
                    {balance > 0 ? (
                      <details>
                        <summary>Check received</summary>
                        <form action={checkBound}>
                          <input type="hidden" name="unit_id" value={unit.id} />
                          <label>
                            Amount
                            <input
                              type="number"
                              name="amount"
                              step="0.01"
                              min="0.01"
                              required
                              defaultValue={balance.toFixed(2)}
                            />
                          </label>
                          <label>
                            Date received
                            <input
                              type="date"
                              name="received_on"
                              defaultValue={today}
                            />
                          </label>
                          <label>
                            Check # (optional)
                            <input type="text" name="check_number" />
                          </label>
                          <label>
                            Note (optional)
                            <input type="text" name="memo" />
                          </label>
                          <div className="btn-row">
                            <button className="btn" type="submit">
                              Record check
                            </button>
                          </div>
                          <p className="small muted">
                            Allocated to the oldest open charges first,
                            through the same posting path as an online
                            payment.
                          </p>
                        </form>
                      </details>
                    ) : null}
                    {owner ? (
                      <details>
                        <summary>Edit</summary>
                        <form action={updateOwnerBound}>
                          <input type="hidden" name="owner_id" value={owner.id} />
                          <label>
                            Name
                            <input
                              type="text"
                              name="display_name"
                              defaultValue={owner.display_name}
                              required
                            />
                          </label>
                          <label>
                            Email
                            <input
                              type="email"
                              name="email"
                              defaultValue={owner.email ?? ""}
                            />
                          </label>
                          <label>
                            Phone
                            <input
                              type="text"
                              name="phone"
                              defaultValue={owner.phone ?? ""}
                            />
                          </label>
                          <label>
                            Mailing address
                            <input
                              type="text"
                              name="mailing_address"
                              defaultValue={owner.mailing_address ?? ""}
                            />
                          </label>
                          <label style={{ fontWeight: 400 }}>
                            <input
                              type="checkbox"
                              name="paper_only"
                              defaultChecked={owner.paper_only}
                              style={{ width: "auto", marginRight: "0.5rem" }}
                            />
                            No email — paper only (this owner gets printed
                            statements in the print pack)
                          </label>
                          <div className="btn-row">
                            <button className="btn" type="submit">
                              Save owner
                            </button>
                          </div>
                        </form>
                        {owner.email &&
                        !owner.paper_only &&
                        !owner.portal_user_id ? (
                          <form action={resendBound}>
                            <input
                              type="hidden"
                              name="owner_id"
                              value={owner.id}
                            />
                            {owner.invited_at ? (
                              <p className="small muted">
                                Invite sent{" "}
                                {new Date(
                                  owner.invited_at,
                                ).toLocaleDateString("en-US", {
                                  dateStyle: "medium",
                                })}
                                . If it never arrived, send it again:
                              </p>
                            ) : (
                              <p className="small muted">
                                This owner has not been invited yet:
                              </p>
                            )}
                            <div className="btn-row">
                              <button className="btn secondary" type="submit">
                                {owner.invited_at
                                  ? "Resend invite"
                                  : "Send invite"}
                              </button>
                            </div>
                          </form>
                        ) : null}
                        <form action={endOwnershipBound}>
                          <input type="hidden" name="owner_id" value={owner.id} />
                          <label>
                            Ownership ended (sale / transfer)
                            <input type="date" name="ownership_end" />
                          </label>
                          <div className="btn-row">
                            <button className="btn danger" type="submit">
                              End ownership (keeps history)
                            </button>
                          </div>
                        </form>
                      </details>
                    ) : null}
                  </td>
                </tr>
              );
            })}
            {units.length === 0 ? (
              <tr>
                <td colSpan={6} className="muted">
                  No units yet. Add them one at a time below, or{" "}
                  import the whole roster from a spreadsheet.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      <div className="grid">
        <div className="card">
          <h2>Add a unit</h2>
          <form action={addUnitBound}>
            <label htmlFor="unit_label">Unit label</label>
            <input id="unit_label" name="unit_label" type="text" required placeholder="Unit 12, 4B, 123 Oak St…" />
            <label htmlFor="building">Building (optional)</label>
            <input id="building" name="building" type="text" />
            <div className="btn-row">
              <button className="btn" type="submit">
                Add unit
              </button>
            </div>
          </form>
        </div>

        <div className="card">
          <h2>Add an owner</h2>
          <form action={addOwnerBound}>
            <label htmlFor="unit_id">Unit</label>
            <select id="unit_id" name="unit_id" required defaultValue="">
              <option value="" disabled>
                Pick a unit…
              </option>
              {units.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.unit_label}
                  {ownerByUnit.has(u.id)
                    ? ` (current: ${ownerByUnit.get(u.id)!.display_name})`
                    : ""}
                </option>
              ))}
            </select>
            <label htmlFor="display_name">Owner name</label>
            <input id="display_name" name="display_name" type="text" required />
            <label htmlFor="email">Email</label>
            <input id="email" name="email" type="email" />
            <label htmlFor="phone">Phone</label>
            <input id="phone" name="phone" type="text" />
            <label htmlFor="mailing_address">Mailing address</label>
            <input id="mailing_address" name="mailing_address" type="text" />
            <label htmlFor="ownership_start">Ownership started</label>
            <input id="ownership_start" name="ownership_start" type="date" />
            <label style={{ fontWeight: 400 }}>
              <input
                type="checkbox"
                name="paper_only"
                style={{ width: "auto", marginRight: "0.5rem" }}
              />
              No email — paper only (printed statements, no email)
            </label>
            <label style={{ fontWeight: 400 }}>
              <input
                type="checkbox"
                name="replace_current"
                style={{ width: "auto", marginRight: "0.5rem" }}
              />
              This replaces the current owner (a sale or transfer — the old
              owner&rsquo;s history is kept)
            </label>
            <div className="btn-row">
              <button className="btn" type="submit">
                Add owner
              </button>
            </div>
          </form>
        </div>
      </div>
    </>
  );
}
