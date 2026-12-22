"use client";
// A Client Component module whose top-level `await` is on a `no-store` fetch.
// In a validated render the fetch hangs, so the module never finishes
// loading: the build must not wait on it, and a page rendering it outside
// <Suspense> has no static shell.
const response = await fetch("data:text/plain,module%20data", { cache: "no-store" });
const text = await response.text();

export function ModuleData() {
  return <p>{text}</p>;
}
