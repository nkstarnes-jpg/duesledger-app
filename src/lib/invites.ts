// Owner invites (migration 28): the counts invite_owners returns,
// and the one place the plain-words confirmation is worded from
// them. The roster button, the setup wizard's final step, and the
// tests all read the same sentences — a confirmation a board member
// sees is counted, never vague: how many went out, and what happens
// for the owners who got none.

export interface InviteCounts {
  invited: number;
  no_email: number;
  paper_only: number;
  already_invited: number;
  claimed: number;
}

export function inviteResultMessage(counts: InviteCounts): string {
  const parts: string[] = [];

  if (counts.invited > 0) {
    parts.push(
      `Invites sent to ${counts.invited} owner${counts.invited === 1 ? "" : "s"}.`,
    );
  } else if (
    counts.already_invited === 0 &&
    counts.claimed === 0 &&
    counts.no_email === 0 &&
    counts.paper_only === 0
  ) {
    parts.push("There are no owners on the roster yet.");
  } else {
    parts.push(
      "No new invites to send — every owner with an email has already been invited or has signed in.",
    );
  }

  if (counts.no_email > 0) {
    parts.push(
      `${counts.no_email} owner${counts.no_email === 1 ? " has" : "s have"} no email — they’ll get paper statements.`,
    );
  }
  if (counts.paper_only > 0) {
    parts.push(
      `${counts.paper_only} owner${counts.paper_only === 1 ? " is" : "s are"} marked paper only — printed statements, no email.`,
    );
  }

  return parts.join(" ");
}
