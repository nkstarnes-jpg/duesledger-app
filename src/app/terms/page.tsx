{/*
  DRAFT — pending attorney review. This copy has not been reviewed by
  counsel and must be reviewed before it is relied on as final terms
  of service.
*/}
import type { Metadata } from "next";
import PublicFooter from "@/components/PublicFooter";

export const metadata: Metadata = {
  title: "Terms of Service",
  description:
    "The terms for using DuesLedger: what the software does and does not do, how billing and cancellation work, and what your board keeps responsibility for.",
  alternates: { canonical: "https://duesledger.com/terms" },
};

export default function TermsPage() {
  return (
    <>
      <div className="lp-legal">
        <h1>Terms of Service</h1>
        <p className="muted">Last updated: December 18, 2026</p>

        <p>
          DuesLedger is a software service operated by Camfront LLC
          (&ldquo;DuesLedger,&rdquo; &ldquo;we,&rdquo; &ldquo;us&rdquo;).
          By using the service, an association and its users agree to these
          terms.
        </p>

        <h2>What DuesLedger is</h2>
        <p>
          DuesLedger is software for self-managed condominium and
          homeowners&rsquo; associations: dues collection, two-fund
          bookkeeping (operating and reserve), an owner-records portal,
          deadline tracking, resale packets, and full exports of the
          association&rsquo;s records.
        </p>

        <h2>What DuesLedger is not</h2>
        <p>
          DuesLedger is not a law firm, an accounting firm, or a licensed
          community association manager, and Camfront LLC does not act as
          your association&rsquo;s manager or accountant. The
          service&rsquo;s compliance features provide deadline tracking and
          reminders only; they are not legal advice and do not replace your
          board&rsquo;s own duties or professional advisors. Your board
          remains responsible for its decisions, filings, and compliance.
        </p>

        <h2>Payments and funds</h2>
        <p>
          Dues payments are processed through Stripe Connect, with the
          association as the merchant of record on its own Stripe account.
          Funds move between owners and the association&rsquo;s own account;
          DuesLedger never holds, pools, or routes association funds.
        </p>

        <h2>Fees</h2>
        <ul>
          <li>
            <strong>Subscription:</strong> $39 per month per association,
            flat. No per-unit pricing.
          </li>
          <li>
            <strong>Processing fees:</strong> payment processing (such as ACH
            and card fees charged by the processor) is passed through at
            cost, with no markup by DuesLedger. The exact fee is disclosed to
            the owner before they pay — for example, a $250 dues payment by
            bank transfer costs the owner $2.02. The board may choose whether
            card payments are enabled for its association.
          </li>
        </ul>

        <h2>Your association&rsquo;s data</h2>
        <p>
          The records an association puts into DuesLedger belong to the
          association. The board can export everything at any time, in
          ordinary files. If the association cancels, it keeps its export;
          nothing is held hostage.
        </p>

        <h2>Acceptable use</h2>
        <p>
          Users must provide accurate information, keep their logins secure,
          and use the service only for their association&rsquo;s legitimate
          business. Boards are responsible for having the right to enter and
          import the owner information they put into the service.
        </p>

        <h2>Availability and changes</h2>
        <p>
          We work to keep the service available and accurate, but it is
          provided &ldquo;as is,&rdquo; without warranties beyond what the
          law requires. Bookkeeping records in the service are generated from
          the information the board enters and the payments the processor
          reports; boards should review their books, just as they would with
          any bookkeeping tool. We may update the service and these terms;
          material changes will be noted on this page with a new date.
        </p>

        <h2>Liability</h2>
        <p>
          To the extent the law allows, Camfront LLC&rsquo;s liability
          arising from the service is limited to the subscription fees the
          association paid in the twelve months before the claim. Nothing in
          these terms limits liability that cannot be limited by law.
        </p>

        <h2>Cancellation</h2>
        <p>
          An association may cancel at any time. Cancellation stops future
          subscription billing; the association should export its records
          before the end of its paid period.
        </p>

        <h2>Contact</h2>
        <p>
          Questions about these terms can be sent to{" "}
          <a href="mailto:support@duesledger.com">support@duesledger.com</a>.
          DuesLedger is operated by Camfront LLC.
        </p>
      </div>
      <PublicFooter />
    </>
  );
}
