"use client";

// Attribute-only hydration mismatch: the server renders aria-label="auto" and
// the browser "light". React 19 reports it through console.error alone and
// keeps the server's attribute.
const isClient = typeof window !== "undefined";

export function AttributeMismatch() {
  return (
    <button
      data-testid="attribute-mismatch-button"
      aria-label={isClient ? "light" : "auto"}
      aria-live="polite"
    >
      Theme
    </button>
  );
}
