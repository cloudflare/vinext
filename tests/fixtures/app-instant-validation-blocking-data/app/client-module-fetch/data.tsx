"use client";
// A `no-store` fetch at the top of a Client Component module. The module
// evaluates while SSR loads the route's client references, before the HTML
// render starts: Next.js's `prerender-client` work unit leaves it hanging
// (server/lib/patch-fetch.ts), so awaiting it outside <Suspense> blocks the
// shell. The fetch is never issued: nothing listens on this port.
import { use } from "react";

const pending = fetch("http://127.0.0.1:9/client-module-fetch", { cache: "no-store" }).then(
  (response) => response.text(),
);

export function ClientModuleData() {
  return <p>{use(pending)}</p>;
}
