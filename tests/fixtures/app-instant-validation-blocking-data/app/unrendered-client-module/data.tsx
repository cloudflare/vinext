"use client";
// A Client Component's `no-store` fetch, which suspends the HTML render in a
// build prerender. Outside <Suspense>, only the render's abort ends the shell.
// The fetch is never issued: nothing listens on this port.
import { use } from "react";

let pending: Promise<string> | undefined;

export function ClientData() {
  pending ??= fetch("http://127.0.0.1:9/unrendered-client-module", { cache: "no-store" }).then(
    (response) => response.text(),
  );
  return <p>{use(pending)}</p>;
}
