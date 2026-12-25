"use client";
// A Client Component module whose top-level `await` is on a `no-store` fetch.
// Like Next.js, the build waits for every client module load, and a module's
// top-level code reads data as it does outside a prerender.
const response = await fetch("data:text/plain,module%20data", { cache: "no-store" });
const text = await response.text();

export function ModuleData() {
  return <p>{text}</p>;
}
