import Link from "next/link";
import { notFound } from "next/navigation";
import { getMembership } from "@/lib/associations";
import { isBoardRole } from "@/lib/types";

interface MoreItem {
  href: string;
  label: string;
  blurb: string;
}

interface MoreGroup {
  heading: string | null;
  items: MoreItem[];
}

export default async function MorePage({
  params,
}: {
  params: Promise<{ associationId: string }>;
}) {
  const { associationId } = await params;

  const membership = await getMembership(associationId);
  if (!membership) notFound();

  const board = isBoardRole(membership.role);
  const base = `/a/${associationId}`;

  const boardGroups: MoreGroup[] = [
    {
      heading: "Money",
      items: [
        {
          href: `${base}/payments`,
          label: "Payments",
          blurb: "The bank connection, money that came in, checks and cash.",
        },
        {
          href: `${base}/delinquency`,
          label: "Who's behind",
          blurb: "Who owes, how long they have owed it, and a reminder to send.",
        },
        {
          href: `${base}/reserves`,
          label: "Reserves",
          blurb: "The roof-and-repairs fund — how full it is against the study.",
        },
        {
          href: `${base}/bank`,
          label: "Bank",
          blurb: "Match the bank statement against the books.",
        },
        {
          href: `${base}/billing`,
          label: "Billing",
          blurb: "The flat $39/month DuesLedger subscription.",
        },
      ],
    },
    {
      heading: "Owners",
      items: [
        {
          href: `${base}/board`,
          label: "Board members",
          blurb: "Who can run this board, and invites for the rest of it.",
        },
        {
          href: `${base}/import`,
          label: "Import roster",
          blurb: "Bring in a spreadsheet of units and owners.",
        },
        {
          href: `${base}/votes`,
          label: "Polls & Votes",
          blurb: "Ask the owners a question and count the answers.",
        },
        {
          href: `${base}/questions`,
          label: "Questions",
          blurb: "Owners ask the board privately — and the board can ask owners, with the answers kept private too.",
        },
        {
          href: `${base}/announcements`,
          label: "Announcements",
          blurb: "News the board posts for every owner to see.",
        },
        {
          href: `${base}/pay`,
          label: "Pay dues",
          blurb: "Pay your own unit's dues, if you own a unit here.",
        },
      ],
    },
    {
      heading: "Records",
      items: [
        {
          href: `${base}/packet`,
          label: "Packet",
          blurb: "The treasurer packet — one file with the whole picture.",
        },
        {
          href: `${base}/compliance`,
          label: "Compliance",
          blurb: "Florida deadlines for this association, with reminders.",
        },
        {
          href: `${base}/resale`,
          label: "Resale",
          blurb: "Paperwork when a unit is sold.",
        },
        {
          href: `${base}/projects`,
          label: "Projects",
          blurb: "Repairs and big jobs the board is tracking.",
        },
        {
          href: `${base}/export`,
          label: "Export",
          blurb: "Download everything — the whole association in one file.",
        },
        {
          href: `${base}/close`,
          label: "Close association",
          blurb: "Shut this association down and hand over its records.",
        },
      ],
    },
  ];

  const groups: MoreGroup[] = board
    ? boardGroups
    : [
        {
          heading: null,
          items: [
            {
              href: `${base}/pay`,
              label: "Pay dues",
              blurb: "Your balance and how to pay it.",
            },
          ],
        },
      ];

  return (
    <>
      <h1>More</h1>
      <p className="muted">
        Everything else, in one place. The everyday jobs live on Home,
        People, Dues, Money out, and Papers.
      </p>
      {groups.map((group) => (
        <div className="card" key={group.heading ?? "owner"}>
          {group.heading ? (
            <h2 style={{ marginTop: 0 }}>{group.heading}</h2>
          ) : null}
          {group.items.map((item, i) => (
            <p
              key={item.href}
              style={{
                margin: 0,
                padding: "0.75rem 0",
                borderTop:
                  i === 0 ? undefined : "1px solid var(--border, #ddd)",
              }}
            >
              <Link href={item.href} style={{ fontSize: "1.1rem" }}>
                {item.label} →
              </Link>
              <br />
              <span className="muted small">{item.blurb}</span>
            </p>
          ))}
        </div>
      ))}
    </>
  );
}
