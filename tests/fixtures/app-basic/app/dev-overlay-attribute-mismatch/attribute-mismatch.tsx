"use client";

// The module runs in the server and in the browser, so only the attribute
// differs: React reports the mismatch to console.error alone (issue #2705).
const isClient = typeof window !== "undefined";

export function AttributeMismatch() {
  return (
    <button data-testid="attribute-mismatch" aria-label={isClient ? "light" : "auto"}>
      Theme
    </button>
  );
}
