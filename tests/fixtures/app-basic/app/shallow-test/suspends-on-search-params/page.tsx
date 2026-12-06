"use client";

// Ported from Next.js: test/e2e/app-dir/shallow-routing/app/(shallow)/suspends-on-search-params/page.tsx
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/shallow-routing/app/(shallow)/suspends-on-search-params/page.tsx

import { useSearchParams } from "next/navigation";
import { Suspense, use, useState } from "react";

// Stands in for a client data library that suspends on a cache keyed by the
// query. vinext addition: a query starting with "slow-" loads for a second, so
// a test can act while the render of its URL is still suspended.
const cache = new Map<string, Promise<string>>();

function load(q: string): Promise<string> {
  let promise = cache.get(q);
  if (promise === undefined) {
    promise = q.startsWith("slow-")
      ? new Promise((resolve) => setTimeout(() => resolve(q), 1000))
      : Promise.resolve(q);
    cache.set(q, promise);
  }
  return promise;
}

function Content() {
  const q = useSearchParams().get("q");
  // Only suspends for the URLs written by the test, so the initial load
  // doesn't depend on it.
  const loaded = q === null ? "(none)" : use(load(q));
  const [value, setValue] = useState("");
  return (
    <>
      <p id="loaded">{loaded}</p>
      <input
        id="input"
        value={value}
        onChange={(event) => {
          setValue(event.target.value);
          window.history.replaceState(null, "", `?q=${event.target.value}`);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            window.history.pushState(null, "", "?q=pushed");
          }
        }}
      />
    </>
  );
}

export default function Page() {
  return (
    <Suspense fallback={<p>Loading...</p>}>
      <Content />
    </Suspense>
  );
}
