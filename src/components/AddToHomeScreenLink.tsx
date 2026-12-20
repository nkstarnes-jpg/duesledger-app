"use client";

import { useState } from "react";
import { useHomeScreenInstall } from "./useHomeScreenInstall";
import { HomeScreenGuide } from "./AddToHomeScreen";

// The quiet way back (Nick's ruling, Dec 20, 2026): once the big
// "DuesLedger on your phone" card is dismissed — or on any signed-in
// page — this small footer link still offers the install. It runs
// the exact same flow as the card's button through the shared
// useHomeScreenInstall hook: the native prompt when the browser
// captured one, the two-step Share guide on iPhone, the menu text
// elsewhere. Unlike the card it stays available after a dismissal;
// it hides only when the app is already running installed
// (standalone), when there is nothing left to install.

export default function AddToHomeScreenLink() {
  const { mode, standalone, activate } = useHomeScreenInstall();
  const [showGuide, setShowGuide] = useState(false);

  if (standalone || mode === null) return null;

  const onTap = async (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    if ((await activate()) === "guide") setShowGuide((v) => !v);
  };

  return (
    <div className="no-print" style={{ marginTop: "0.25rem" }}>
      <p className="small muted" style={{ margin: 0 }}>
        <a href="#" onClick={onTap}>
          Add to home screen
        </a>
      </p>
      {showGuide ? (
        <div style={{ marginTop: "0.25rem" }}>
          <HomeScreenGuide mode={mode} />
        </div>
      ) : null}
    </div>
  );
}
