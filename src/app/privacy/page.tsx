{/*
  DRAFT — pending attorney review. This copy has not been reviewed by
  counsel and must be reviewed before it is relied on as a final
  privacy policy.
*/}
import type { Metadata } from "next";
import PublicFooter from "@/components/PublicFooter";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description:
    "What information DuesLedger holds for your association and its owners, why we hold it, and what we never do with it — explained in plain language.",
  alternates: { canonical: "https://duesledger.com/privacy" },
};

export default function PrivacyPage() {
  return (
    <>
      <div className="lp-legal">
        <h1>Privacy Policy</h1>
        <p className="muted">Last updated: December 18, 2026</p>

        <p>
          DuesLedger is a software service operated by Camfront LLC
          (&ldquo;DuesLedger,&rdquo; &ldquo;we,&rdquo; &ldquo;us&rdquo;) for
          small, self-managed condominium and homeowners&rsquo; associations.
          This policy explains, in plain language, what information the
          service holds, why, and what we do not do with it.
        </p>

        <h2>What we collect</h2>
        <ul>
          <li>
            <strong>Account information</strong> — the name and email address
            of board members and owners who sign up, so they can log in.
          </li>
          <li>
            <strong>Association records</strong> — the information a board
            enters or imports to run its books: unit and owner rosters (names,
            contact details, unit addresses), dues schedules, charges,
            payments, ledger entries, reserve figures, documents the board
            uploads (such as bylaws, budgets, minutes, and insurance), and
            deadline dates.
          </li>
          <li>
            <strong>Payment information</strong> — dues payments are processed
            by Stripe. We never see or store full card numbers or bank
            logins. We keep payment records (amount, date, status, and the
            last few digits a processor reports) so the books balance.
          </li>
          <li>
            <strong>Basic technical information</strong> — the minimum needed
            to keep accounts signed in and the service secure.
          </li>
        </ul>

        <h2>What we never collect or store</h2>
        <p>
          We do not collect or store Social Security numbers, dates of birth,
          bank account logins, or full credit or debit card numbers. If a
          document a board uploads happens to contain something sensitive, it
          stays in that association&rsquo;s private records and is visible
          only to people the board authorizes.
        </p>

        <h2>How we use it</h2>
        <p>
          We use this information only to operate the service: keeping the
          association&rsquo;s books, collecting dues, sending the reminders
          and notices the board has turned on, tracking deadlines, generating
          packets and exports, and supporting the board. We do not sell
          personal information, and we do not use association records for
          advertising.
        </p>

        <h2>Payments and your money</h2>
        <p>
          Payments run through Stripe Connect. The association is the
          merchant of record on its own payments: dues go from the owner to
          the association&rsquo;s own account. DuesLedger never holds, pools,
          or routes association funds. Stripe&rsquo;s own privacy policy
          covers the payment details Stripe handles.
        </p>

        <h2>Who can see what</h2>
        <p>
          An association&rsquo;s records are visible only to that
          association&rsquo;s authorized board members and owners, according
          to the access the board sets up. One association cannot see
          another&rsquo;s records. We may use service providers (such as our
          hosting and payment providers) who process information only to run
          the service.
        </p>

        <h2>Keeping and deleting information</h2>
        <p>
          Records are kept while the association uses the service, because
          they are the association&rsquo;s books. A board can export
          everything at any time. If an association leaves DuesLedger, it can
          request deletion of its records; some records may be kept where the
          law requires it.
        </p>

        <h2>Your choices</h2>
        <p>
          If your information is in an association&rsquo;s roster, your board
          controls it day to day. You can also email us at{" "}
          <a href="mailto:support@duesledger.com">support@duesledger.com</a>{" "}
          with a privacy question or request, and we will work with the board
          to resolve it.
        </p>

        <h2>Changes to this policy</h2>
        <p>
          If this policy changes in a way that matters, we will note the new
          date at the top of this page and, where appropriate, tell boards
          through the service.
        </p>

        <h2>Contact</h2>
        <p>
          DuesLedger is operated by Camfront LLC. Questions about this policy
          can be sent to{" "}
          <a href="mailto:support@duesledger.com">support@duesledger.com</a>.
        </p>
      </div>
      <PublicFooter />
    </>
  );
}
