"use client";
// A Client Component's fetch runs in the SSR render. Next.js's
// `prerender-client` work unit leaves a `no-store` fetch hanging there
// (server/lib/patch-fetch.ts), so awaiting it outside <Suspense> blocks the
// shell. The fetch is never issued: nothing listens on this port.
import { use } from "react";

let pending: Promise<string> | undefined;

export function ClientData() {
  pending ??= fetch("http://127.0.0.1:9/client-fetch", { cache: "no-store" }).then((response) =>
    response.text(),
  );
  return <p>{use(pending)}</p>;
}
