import Link from "next/link";

export default function PublicFooter() {
  return (
    <footer className="lp-footer no-print">
      <div className="lp-footer-links">
        <Link href="/privacy">Privacy Policy</Link>
        <Link href="/terms">Terms of Service</Link>
        <Link href="/#contact">Contact</Link>
      </div>
      <p>
        DuesLedger is a product of Camfront LLC. DuesLedger is software only —
        not a community association manager, property manager, accounting firm,
        or law firm, and nothing on this site is legal advice.
      </p>
      <p className="lp-footer-copy">© 2026 Camfront LLC · www.duesledger.com</p>
    </footer>
  );
}
