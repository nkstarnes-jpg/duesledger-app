"use client";

import { useEffect, useState } from "react";

// Shared home-screen install logic for the big card
// (AddToHomeScreen) and the quiet footer link
// (AddToHomeScreenLink) — one capture of the browser's install
// prompt, one dismiss flag, so the two can never drift apart.
// Behavior by platform:
//   * Android / Chrome: captures beforeinstallprompt and the tap
//     runs the browser's own one-tap install.
//   * iPhone / Safari: Apple offers no one-tap path, so the tap
//     opens a short two-step guide (Share → Add to Home Screen).
//   * Desktop or anything else: the tap shows the plain explanation.
// The card hides when the app is already running installed
// (standalone) and after "Not now" — the choice is remembered in
// this browser only. The footer link ignores the dismiss flag (it
// is the way back) but still hides in standalone.

export interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export const HOMESCREEN_DISMISS_KEY = "duesledger-homescreen-dismissed";

export type HomeScreenMode = "install" | "ios" | "guide" | null;

export function useHomeScreenInstall() {
  const [mode, setMode] = useState<HomeScreenMode>(null);
  const [deferred, setDeferred] = useState<InstallPromptEvent | null>(null);
  const [dismissed, setDismissed] = useState(true);
  const [standalone, setStandalone] = useState(false);

  useEffect(() => {
    if (window.matchMedia("(display-mode: standalone)").matches) {
      // Already installed and running as an app: nothing to offer.
      setStandalone(true);
      return;
    }
    setDismissed(
      localStorage.getItem(HOMESCREEN_DISMISS_KEY) === "1",
    );

    const ua = window.navigator.userAgent;
    const isIos = /iphone|ipad|ipod/i.test(ua);
    setMode(isIos ? "ios" : "guide");

    const onPrompt = (e: Event) => {
      e.preventDefault();
      setDeferred(e as InstallPromptEvent);
      setMode("install");
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    return () => window.removeEventListener("beforeinstallprompt", onPrompt);
  }, []);

  const dismiss = () => {
    localStorage.setItem(HOMESCREEN_DISMISS_KEY, "1");
    setDismissed(true);
  };

  // Run the install flow for one tap. Resolves "prompt" when the
  // browser's native prompt ran (an accepted install also records
  // the dismiss flag, like the card's button always has), or
  // "guide" when the caller should show the manual steps instead —
  // including when a captured prompt turns out to be spent (a
  // second component on the same page may hold the same event).
  const activate = async (): Promise<"prompt" | "guide"> => {
    if (mode === "install" && deferred) {
      try {
        await deferred.prompt();
        const choice = await deferred.userChoice;
        if (choice.outcome === "accepted") dismiss();
        setDeferred(null);
        return "prompt";
      } catch {
        setDeferred(null);
        return "guide";
      }
    }
    return "guide";
  };

  return { mode, dismissed, standalone, dismiss, activate };
}
