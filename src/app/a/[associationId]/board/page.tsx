import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import type {
  BoardInvite,
  Membership,
  MembershipRole,
} from "@/lib/types";
import { cancelInvite, inviteBoardMember, removeBoardMember } from "./actions";
import RemoveMember from "./RemoveMember";

const ROLE_LABELS: Record<MembershipRole, string> = {
  president: "President",
  treasurer: "Treasurer",
  secretary: "Secretary",
  board_member: "Board member",
  owner: "Owner",
  bookkeeper_view: "Bookkeeper (view only)",
};

const INVITABLE: MembershipRole[] = [
  "president",
  "treasurer",
  "secretary",
  "board_member",
  "bookkeeper_view",
];

export default async function BoardPage({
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

  const { data: membersData } = await supabase
    .from("memberships")
    .select("id, association_id, user_id, role, is_primary_contact")
    .eq("association_id", associationId)
    .order("created_at", { ascending: true });
  const members = (membersData ?? []) as unknown as Membership[];

  // Names and emails come from profiles — RLS lets a member read the
  // profiles of people who share an association with them.
  const { data: profilesData } = await supabase
    .from("profiles")
    .select("id, email, full_name")
    .in(
      "id",
      members.length > 0
        ? members.map((m) => m.user_id)
        : ["00000000-0000-0000-0000-000000000000"],
    );
  const profileById = new Map(
    (
      (profilesData ?? []) as unknown as {
        id: string;
        email: string;
        full_name: string;
      }[]
    ).map((p) => [p.id, p]),
  );

  const { data: invitesData } = await supabase
    .from("board_invites")
    .select(
      "id, association_id, email, role, invited_by_user_id, created_at, accepted_at, accepted_by_user_id",
    )
    .eq("association_id", associationId)
    .is("accepted_at", null)
    .order("created_at", { ascending: true });
  const invites = (invitesData ?? []) as unknown as BoardInvite[];

  const inviteBound = inviteBoardMember.bind(null, associationId);
  const cancelBound = cancelInvite.bind(null, associationId);
  const removeBound = removeBoardMember.bind(null, associationId);

  return (
    <>
      <h1>Board members</h1>
      <p className="muted">
        Everyone who can run this association&rsquo;s DuesLedger. A board
        is usually more than one person — invite the rest of yours.
      </p>
      {error ? <div className="notice error">{error}</div> : null}
      {notice ? <div className="notice info">{notice}</div> : null}

      <div className="card">
        <h2>On the board now</h2>
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Role</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {members.map((m) => {
              const profile = profileById.get(m.user_id);
              return (
                <tr key={m.id}>
                  <td>
                    {profile?.full_name || "—"}
                    {m.user_id === board.user_id ? (
                      <span className="small muted"> (you)</span>
                    ) : null}
                  </td>
                  <td className="small">{profile?.email ?? "—"}</td>
                  <td>{ROLE_LABELS[m.role]}</td>
                  <td>
                    {m.user_id !== board.user_id ? (
                      <RemoveMember
                        name={profile?.full_name || profile?.email || "this member"}
                        membershipId={m.id}
                        removeAction={removeBound}
                      />
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="card">
        <h2>Invite a board member</h2>
        <p className="muted small">
          They accept from their own DuesLedger home screen — the invite
          is waiting for the login that uses this email address. If they
          don&rsquo;t have a login yet, they sign up with this same email
          first, and the invite is there when they arrive. No email is
          sent by DuesLedger; tell them it&rsquo;s coming.
        </p>
        <form action={inviteBound}>
          <label>
            Email address
            <input
              type="email"
              name="email"
              required
              placeholder="neighbor@example.com"
            />
          </label>
          <label>
            Role
            <select name="role" defaultValue="board_member">
              {INVITABLE.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABELS[r]}
                </option>
              ))}
            </select>
          </label>
          <div className="btn-row">
            <button className="btn" type="submit">
              Create invite
            </button>
          </div>
        </form>
      </div>

      <div className="card">
        <h2>Invites waiting</h2>
        {invites.length === 0 ? (
          <p className="muted">No invites are waiting right now.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Email</th>
                <th>Role</th>
                <th>Invited</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {invites.map((inv) => (
                <tr key={inv.id}>
                  <td className="small">{inv.email}</td>
                  <td>{ROLE_LABELS[inv.role]}</td>
                  <td className="small">
                    {new Date(inv.created_at).toLocaleDateString("en-US")}
                  </td>
                  <td>
                    <form action={cancelBound}>
                      <input type="hidden" name="invite_id" value={inv.id} />
                      <button className="btn danger" type="submit">
                        Cancel invite
                      </button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
