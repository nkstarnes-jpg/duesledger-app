"use client";

import { useState } from "react";
import {
  useHomeScreenInstall,
  type HomeScreenMode,
} from "./useHomeScreenInstall";

// "Put DuesLedger on your home screen" — a real button, not a quiet
// hint (Nick's ruling, Dec 19, 2026). The install logic lives in
// useHomeScreenInstall, shared with the footer link.
// Placement (Nick's ruling, Dec 20, 2026): the card always sits
// BELOW the main action — under the pay card on the owner pay page,
// under the receipt confirmation right after a payment, and at the
// bottom of board Home below the fund balances. First thing on
// screen is the money and the action the user came for.
// Hidden when the app is already running installed (standalone),
// and dismissible — the choice is remembered in this browser only;
// the small footer link remains as the way back.

export function HomeScreenGuide({ mode }: { mode: HomeScreenMode }) {
  if (mode === "ios") {
    return (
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
    );
  }
  return (
    <p className="small muted" style={{ marginBottom: 0 }}>
      In your browser&rsquo;s menu, choose{" "}
      <strong>Install app</strong> or{" "}
      <strong>Add to Home screen</strong>. The DuesLedger icon
      lands on your home screen and opens like an app.
    </p>
  );
}

export default function AddToHomeScreen() {
  const { mode, dismissed, standalone, dismiss, activate } =
    useHomeScreenInstall();
  const [showGuide, setShowGuide] = useState(false);

  if (standalone || dismissed || mode === null) return null;

  const onTap = async () => {
    if ((await activate()) === "guide") setShowGuide((v) => !v);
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
      {showGuide ? <HomeScreenGuide mode={mode} /> : null}
    </div>
  );
}
