import type { MetadataRoute } from "next";

// Public sitemap for duesledger.com — only the pages readable without an
// account. Served at /sitemap.xml by the app router.
export default function sitemap(): MetadataRoute.Sitemap {
  const base = "https://duesledger.com";
  return [
    { url: `${base}/`, changeFrequency: "monthly", priority: 1 },
    { url: `${base}/demo`, changeFrequency: "monthly", priority: 0.8 },
    { url: `${base}/florida-records`, changeFrequency: "monthly", priority: 0.8 },
    { url: `${base}/privacy`, changeFrequency: "yearly", priority: 0.5 },
    { url: `${base}/terms`, changeFrequency: "yearly", priority: 0.5 },
    { url: `${base}/login`, changeFrequency: "yearly", priority: 0.3 },
    { url: `${base}/signup`, changeFrequency: "yearly", priority: 0.5 },
  ];
}
