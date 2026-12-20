import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

type CookieToSet = { name: string; value: string; options: CookieOptions };

export async function updateSession(request: NextRequest) {
  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet: CookieToSet[]) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value),
          );
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options),
          );
        },
      },
    },
  );

  // Refresh the auth token. Do not run code between client creation and
  // getUser() — it can cause hard-to-debug random logouts.
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const isAuthPage =
    request.nextUrl.pathname.startsWith("/login") ||
    request.nextUrl.pathname.startsWith("/signup") ||
    request.nextUrl.pathname.startsWith("/auth/");

  // Public marketing/legal pages: the front page at /, plus /privacy and
  // /terms, must be readable without an account (the one-website rule —
  // duesledger.com is the app itself). /demo is the read-only sales
  // demo — a made-up association rendered server-side with values only.
  // /sitemap.xml and /robots.txt are public too — crawlers fetch them
  // anonymously.
  const isPublicPage =
    request.nextUrl.pathname === "/" ||
    request.nextUrl.pathname === "/demo" ||
    request.nextUrl.pathname === "/florida-records" ||
    request.nextUrl.pathname === "/privacy" ||
    request.nextUrl.pathname === "/terms" ||
    request.nextUrl.pathname === "/sitemap.xml" ||
    request.nextUrl.pathname === "/manifest.webmanifest" ||
    request.nextUrl.pathname === "/robots.txt";

  // The Stripe webhook is called by Stripe's servers, which never carry a
  // session. It authenticates by Stripe signature instead — without this
  // exemption every live payment event would bounce to /login and no
  // payment would ever be confirmed. (Found live Dec 19, 2026: the route
  // answered 307 → /login to an unsigned probe.)
  const isStripeWebhook =
    request.nextUrl.pathname === "/api/stripe/webhook";

  // The cron routes are called by Vercel Cron, which carries no
  // session either. They authenticate with the CRON_SECRET bearer
  // header, checked inside each route — without this exemption the
  // runs would bounce to /login and no autopay charge or queued
  // email would ever fire.
  const isCronRoute = request.nextUrl.pathname.startsWith("/api/cron/");

  if (!user && !isAuthPage && !isPublicPage && !isStripeWebhook && !isCronRoute) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    return NextResponse.redirect(url);
  }

  return response;
}
