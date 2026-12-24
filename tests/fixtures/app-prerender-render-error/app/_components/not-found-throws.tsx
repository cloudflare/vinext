"use client";

// Throws while the not-found document renders. A client component, so it
// throws only where the not-found page is shown, not wherever the root
// layout's not-found boundary is set up.
export function NotFoundThrows(): React.ReactNode {
  throw new Error("boom from not-found render");
}
