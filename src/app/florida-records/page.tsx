import type { Metadata } from "next";
import Link from "next/link";
import PublicFooter from "@/components/PublicFooter";
import Checklist, { type RecordItem } from "./Checklist";

// The Florida records self-audit: the 18 official records a Florida
// condo association with 25 or more units must post for owners under
// § 718.111(12)(g), Florida Statutes — in plain words, as a two-
// minute checklist. The wording below paraphrases the statute for
// readability; the statute itself controls. This page is general
// information, not legal advice.

export const metadata: Metadata = {
  title: {
    absolute:
      "Florida Condo Records — The § 718.111(12)(g) Checklist — DuesLedger",
  },
  description:
    "The 18 official records Florida condo associations with 25 or more units must post for owners under § 718.111(12)(g) — a free two-minute self-audit.",
  alternates: { canonical: "https://duesledger.com/florida-records" },
  openGraph: {
    title: "Florida Condo Records — The § 718.111(12)(g) Checklist",
    description:
      "The 18 official records Florida condo associations with 25 or more units must post for owners under § 718.111(12)(g) — a free two-minute self-audit.",
    url: "https://duesledger.com/florida-records",
  },
  twitter: {
    title: "Florida Condo Records — The § 718.111(12)(g) Checklist",
    description:
      "The 18 official records Florida condo associations with 25 or more units must post for owners under § 718.111(12)(g) — a free two-minute self-audit.",
  },
};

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

// The questions boards actually type into a search box, answered from
// the statute text in COUNSEL_NOTES.md (§ 718.111(12)(g), read
// Dec 19, 2026). The visible FAQ below and the FAQPage JSON-LD are
// rendered from this one list, so they can never drift apart.
const FAQS: { question: string; answer: string }[] = [
  {
    question:
      "Which Florida condo associations have to post their records online?",
    answer:
      "Associations managing a condominium with 25 or more units — not counting timeshare units — must post the 18 records listed in § 718.111(12)(g) on a website or in an app owners can download. The 25-unit threshold took effect January 1, 2026; before that it was 150 units.",
  },
  {
    question: "How quickly does a new record have to be posted?",
    answer:
      "Within 30 days after the association receives or creates the document, unless a shorter period applies. Meeting notices run on their own clocks — an owner-meeting notice and agenda at least 14 days ahead, and anything to be voted on at least 7 days ahead.",
  },
  {
    question: "Do the records have to sit behind a password?",
    answer:
      "Yes. The records go in a protected section that only unit owners and association employees can open, and the association provides a username and password when an owner asks in writing. Records the law protects from owner access must not be posted at all, and protected information inside a required document must be redacted first.",
  },
  {
    question: "What happens if our board doesn’t post the records?",
    answer:
      "The posting rule itself says a missed posting does not, on its own, undo a board action (§ 718.111(12)(g)4.). The records still belong to the owners by law — an owner can ask for them, and can ask in writing for access to the protected section. What the statute requires controls; this page is general information, not legal advice.",
  },
];

const FAQ_JSON_LD = {
  "@context": "https://schema.org",
  "@type": "FAQPage",
  mainEntity: FAQS.map((f) => ({
    "@type": "Question",
    name: f.question,
    acceptedAnswer: { "@type": "Answer", text: f.answer },
  })),
};

export default function FloridaRecordsPage() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(FAQ_JSON_LD),
        }}
      />
      <section className="lp-section">
        <p className="lp-eyebrow">Florida condo boards · Free self-audit</p>
        <h1 className="lp-h1">
          Is your records portal actually legal?
        </h1>
        <p className="lp-lede">
          Since January 1, 2026, every Florida condo association with
          25 or more units must keep these 18 records — the list in
          § 718.111(12)(g), Florida Statutes — posted on a website or
          app where owners can see them, each new one within 30 days
          of receiving or creating it. Run the list: if your owners
          can open it online today, check it.
        </p>
      </section>

      <section className="lp-section">
        <Checklist items={ITEMS} />
      </section>

      <section className="lp-section">
        <h2 className="lp-h2">What else the rule requires</h2>
        <div className="lp-grid lp-grid-2">
          <div className="lp-tile">
            <h3>A protected section, owners only</h3>
            <p>
              The records must sit in a section of the website or app
              that only unit owners and association employees can
              open. When an owner asks in writing, the association
              provides a username and password
              (§ 718.111(12)(g)1.).
            </p>
          </div>
          <div className="lp-tile">
            <h3>Some records stay off — on purpose</h3>
            <p>
              Records the law protects from owner access
              (§ 718.111(12)(c)) must not be posted at all, and
              protected information inside a document that does
              belong on the list has to be redacted before it goes
              up (§ 718.111(12)(g)3.).
            </p>
          </div>
        </div>
      </section>

      <section className="lp-section">
        <h2 className="lp-h2">What happens if you don&rsquo;t</h2>
        <p className="lp-section-lede">
          Less than you might fear, and more than nothing. The
          statute says a failure to post does not, by itself, undo a
          board action (§ 718.111(12)(g)4.). But the records are the
          owners&rsquo; by law: an owner can ask for them, and can
          ask in writing for a username and password to the protected
          section. A board that stays posted stays out of that
          argument entirely. The statute itself controls — this page
          is general information, not legal advice.
        </p>
        <p className="small muted">
          One scope note: this page is about Florida condominiums,
          which live in chapter 718. Homeowners&rsquo; associations
          follow chapter 720, which has its own, different records
          rule — if you run an HOA, this checklist is not your list.
        </p>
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

      <section className="lp-section">
        <h2 className="lp-h2">Questions boards ask</h2>
        {FAQS.map((f) => (
          <div key={f.question} style={{ marginBottom: "1.5rem" }}>
            <h3>{f.question}</h3>
            <p>{f.answer}</p>
          </div>
        ))}
      </section>

      <PublicFooter />
    </>
  );
}
