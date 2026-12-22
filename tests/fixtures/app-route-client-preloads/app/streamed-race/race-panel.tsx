"use client";

import "./race-panel.css";

// Awaits at the top level on the server, so a render streams it.
if (typeof window === "undefined") {
  await new Promise((resolve) => setTimeout(resolve, 100));
}

export function RacePanel() {
  return (
    <p className="race-panel" data-testid="race-panel">
      panel
    </p>
  );
}
