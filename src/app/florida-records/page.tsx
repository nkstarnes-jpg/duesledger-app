import Link from "next/link";
import PublicFooter from "@/components/PublicFooter";
import Checklist, { type RecordItem } from "./Checklist";

// The Florida records self-audit: the 18 official records a Florida
// condo association with 25 or more units must post for owners under
// § 718.111(12)(g), Florida Statutes — in plain words, as a two-
// minute checklist. The wording below paraphrases the statute for
// readability; the statute itself controls. This page is general
// information, not legal advice.

const ITEMS: RecordItem[] = [
  {
    title: "Declaration of condominium",
    detail: "The recorded declaration, plus every amendment to it.",
  },
  {
    title: "Bylaws",
    detail: "The recorded bylaws, plus every amendment.",
  },
  {
    title: "Articles of incorporation",
    detail: "The copy filed with the state, plus every amendment.",
  },
  {
    title: "The rules",
    detail: "A current copy of the association's rules.",
  },
  {
    title: "Board meeting minutes",
    detail: "Approved minutes of all board meetings from the last 12 months.",
  },
  {
    title: "Meeting videos",
    detail:
      "Recordings (or links to them) of meetings held by video conference in the last 12 months.",
  },
  {
    title: "Contracts and bids",
    detail:
      "A list of all contracts the association is party to — and bids received in the past year (summaries for bids over $500).",
  },
  {
    title: "Budgets",
    detail: "The annual budget, plus any proposed budget for the annual meeting.",
  },
  {
    title: "Financial reports",
    detail:
      "The annual financial report, plus any monthly income or expense statement going to a meeting.",
  },
  {
    title: "Director certifications",
    detail: "Each board member's statutory certification.",
  },
  {
    title: "Director-interest contracts",
    detail:
      "Contracts with a director, officer, or a company a director is involved in.",
  },
  {
    title: "Conflict-of-interest documents",
    detail: "Contracts and documents about a possible conflict of interest.",
  },
  {
    title: "Owner meeting notices",
    detail:
      "Notice and agenda at least 14 days before an owner meeting — and anything to be voted on, at least 7 days before.",
  },
  {
    title: "Board meeting notices",
    detail: "Notice, agenda, and the documents for each board meeting.",
  },
  {
    title: "Inspection reports",
    detail:
      "Milestone inspection reports and any other structural or life-safety inspection report.",
  },
  {
    title: "Reserve study",
    detail: "The most recent structural integrity reserve study, if one applies to your building.",
  },
  {
    title: "Building permits",
    detail: "Copies of permits for construction going on now or planned.",
  },
  {
    title: "Required affidavits",
    detail: "Copies of the affidavits Florida law requires the association to keep.",
  },
];

export default function FloridaRecordsPage() {
  return (
    <>
      <section className="lp-section">
        <p className="lp-eyebrow">Florida condo boards · Free self-audit</p>
        <h1 className="lp-h1">
          Is your records portal actually legal?
        </h1>
        <p className="lp-lede">
          Since January 1, 2026, every Florida condo association with
          25 or more units must keep these 18 records posted on a
          website or app where owners can see them — each new one
          within 30 days of receiving or creating it. Run the list: if
          your owners can open it online today, check it.
        </p>
      </section>

      <section className="lp-section">
        <Checklist items={ITEMS} />
      </section>

      <section className="lp-section">
        <h2 className="lp-h2">DuesLedger tracks these for you</h2>
        <div className="lp-grid lp-grid-2">
          <div className="lp-tile">
            <h3>A home for every record on the list</h3>
            <p>
              The owner-records portal is organized around this exact
              list — minutes, budgets, financials, rules, insurance,
              and the rest — in a protected section only your owners
              can open.
            </p>
          </div>
          <div className="lp-tile">
            <h3>The posting date, tracked</h3>
            <p>
              Every record carries the date it was posted, so nothing
              quietly goes stale past Florida&rsquo;s 30-day window —
              you can see at a glance what is up and what is owed.
            </p>
          </div>
        </div>
        <div className="btn-row" style={{ marginTop: "1.25rem" }}>
          <Link className="btn lp-btn-lg" href="/signup">
            Get started — $39/month flat
          </Link>
          <Link className="btn secondary lp-btn-lg" href="/demo">
            See the live demo
          </Link>
        </div>
        <p className="small muted" style={{ marginTop: "1.5rem" }}>
          This checklist paraphrases § 718.111(12)(g), Florida
          Statutes, for readability; the statute itself controls. It
          is general information, not legal advice. Records the law
          protects from owner access must be withheld or redacted
          before posting.
        </p>
      </section>

      <PublicFooter />
    </>
  );
}
