import type { MetadataRoute } from "next";

// Robots rules for duesledger.com — public marketing/legal pages are
// crawlable; the signed-in app, API and auth-callback areas are not.
// Served at /robots.txt by the app router.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: ["/a/", "/api/", "/associations/", "/auth/"],
    },
    sitemap: "https://duesledger.com/sitemap.xml",
  };
}
