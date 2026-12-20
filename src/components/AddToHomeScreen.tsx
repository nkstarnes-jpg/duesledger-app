"use client";

import { useEffect, useState } from "react";

// "Put DuesLedger on your home screen" — a real button, not a quiet
// hint (Nick's ruling, Dec 19, 2026). Behavior by platform:
//   * Android / Chrome: captures beforeinstallprompt and the tap
//     runs the browser's own one-tap install.
//   * iPhone / Safari: Apple offers no one-tap path, so the tap
//     opens a short two-step guide (Share → Add to Home Screen).
//   * Desktop or anything else: the tap shows the plain explanation.
// Hidden when the app is already running installed (standalone), and
// dismissible — the choice is remembered in this browser only.

interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

const DISMISS_KEY = "duesledger-homescreen-dismissed";

type Mode = "install" | "ios" | "guide" | null;

export default function AddToHomeScreen() {
  const [mode, setMode] = useState<Mode>(null);
  const [deferred, setDeferred] = useState<InstallPromptEvent | null>(null);
  const [showGuide, setShowGuide] = useState(false);
  const [dismissed, setDismissed] = useState(true);

  useEffect(() => {
    if (window.matchMedia("(display-mode: standalone)").matches) return;
    if (localStorage.getItem(DISMISS_KEY) === "1") return;
    setDismissed(false);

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

  if (dismissed || mode === null) return null;

  const dismiss = () => {
    localStorage.setItem(DISMISS_KEY, "1");
    setDismissed(true);
  };

  const onTap = async () => {
    if (mode === "install" && deferred) {
      await deferred.prompt();
      const choice = await deferred.userChoice;
      if (choice.outcome === "accepted") dismiss();
      setDeferred(null);
      return;
    }
    setShowGuide((v) => !v);
  };

  return (
    <div className="card no-print">
      <h2 style={{ marginTop: 0 }}>DuesLedger on your phone</h2>
      <p className="muted">
        Put DuesLedger on your home screen — it opens like an app, with
        no app store and nothing to download.
      </p>
      <div className="btn-row">
        <button
          className="btn"
          type="button"
          onClick={onTap}
          style={{ minHeight: "3rem", padding: "0.75rem 1.25rem" }}
        >
          Put DuesLedger on your home screen
        </button>
        <button className="btn secondary" type="button" onClick={dismiss}>
          Not now
        </button>
      </div>
      {showGuide ? (
        mode === "ios" ? (
          <ol className="small" style={{ marginBottom: 0 }}>
            <li>
              Tap the <strong>Share</strong> button at the bottom of
              Safari (the square with an arrow pointing up).
            </li>
            <li>
              Tap <strong>Add to Home Screen</strong>, then{" "}
              <strong>Add</strong>. The DuesLedger icon lands on your
              home screen.
            </li>
          </ol>
        ) : (
          <p className="small muted" style={{ marginBottom: 0 }}>
            In your browser&rsquo;s menu, choose{" "}
            <strong>Install app</strong> or{" "}
            <strong>Add to Home screen</strong>. The DuesLedger icon
            lands on your home screen and opens like an app.
          </p>
        )
      ) : null}
    </div>
  );
}
