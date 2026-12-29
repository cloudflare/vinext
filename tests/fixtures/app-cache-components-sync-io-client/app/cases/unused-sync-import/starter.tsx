"use client";

import "./starter.css";

// The module starts an import at its top level that never settles, and
// doesn't wait for it.
void import("./never");

export function Starter() {
  return <div id="starter">never</div>;
}
