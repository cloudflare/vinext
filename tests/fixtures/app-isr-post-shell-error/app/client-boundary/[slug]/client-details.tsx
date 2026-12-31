"use client";

const FAILING_CLIENT_BOUNDARY = Symbol.for(
  "vinext.test.app-isr-post-shell-error.failingClientBoundary",
);

// Throws while server rendering when the test sets the flag, as a
// browser-only API read during SSR would. React recovers the boundary by
// rendering it on the client.
export function ClientDetails() {
  if (typeof window === "undefined" && Reflect.get(globalThis, FAILING_CLIENT_BOUNDARY) === true) {
    throw new Error("not-found client details failed");
  }
  return <span data-testid="boundary-details">details</span>;
}
