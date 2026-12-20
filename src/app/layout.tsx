import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import SignOutButton from "@/components/SignOutButton";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL("https://duesledger.com"),
  title: {
    default: "DuesLedger",
    template: "%s — DuesLedger",
  },
  description:
    "Dues, books, and deadlines for small self-managed condo and HOA boards.",
  openGraph: {
    type: "website",
    siteName: "DuesLedger",
    title: "DuesLedger",
    description:
      "Dues, books, and deadlines for small self-managed condo and HOA boards.",
    url: "https://duesledger.com",
    images: [
      {
        url: "/og-image.png",
        width: 1200,
        height: 630,
        alt: "DuesLedger — $39/month dues, records, and Florida deadlines for self-managed boards",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "DuesLedger",
    description:
      "Dues, books, and deadlines for small self-managed condo and HOA boards.",
    images: ["/og-image.png"],
  },
  icons: {
    icon: [
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: "/apple-touch-icon.png",
  },
  appleWebApp: {
    capable: true,
    title: "DuesLedger",
    statusBarStyle: "default",
  },
};

export const viewport: Viewport = {
  themeColor: "#12355b",
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  return (
    <html lang="en">
      <body>
        <header className="topbar no-print">
          <Link className="brand" href="/">
            DuesLedger
          </Link>
          {user ? (
            <>
              <nav>
                <Link href="/">My associations</Link>
                <Link href="/associations/new">New association</Link>
              </nav>
              <div className="spacer" />
              <span className="user-email">{user.email}</span>
              <SignOutButton />
            </>
          ) : (
            <>
              <div className="spacer" />
              <nav>
                <Link href="/login">Sign in</Link>
              </nav>
              <Link className="btn lp-signup-btn" href="/signup">
                Sign up
              </Link>
            </>
          )}
        </header>
        <main className="container">{children}</main>
      </body>
    </html>
  );
}
