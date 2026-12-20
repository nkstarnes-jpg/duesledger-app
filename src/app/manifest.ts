import type { MetadataRoute } from "next";

// The web app manifest — what makes "Put DuesLedger on your home
// screen" real. Served at /manifest.webmanifest by the app router
// and linked automatically by Next. Installing adds the icon to the
// phone's home screen and opens DuesLedger full-screen, like an app,
// with no app store involved — the answer we give when a board asks
// "where's the app?": there is nothing to download and no password
// for owners to forget.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "DuesLedger",
    short_name: "DuesLedger",
    description:
      "Dues, books, and deadlines for small self-managed condo and HOA boards.",
    start_url: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#12355b",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
      {
        src: "/icon-maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}
