"use client";

export default function PrintButton() {
  return (
    <button
      className="btn"
      type="button"
      onClick={() => window.print()}
      style={{ minHeight: "3rem", padding: "0.75rem 1.25rem" }}
    >
      Print the pack (or save as PDF)
    </button>
  );
}
