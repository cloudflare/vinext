"use client";

// The module starts an import at its top level that never settles.
await import("./never");

export function Importer() {
  return <div id="importer">never</div>;
}
