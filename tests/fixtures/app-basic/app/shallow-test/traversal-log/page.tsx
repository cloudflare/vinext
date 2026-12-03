"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useLayoutEffect, useState } from "react";

/**
 * Records the query each commit renders, next to the browser's, so a test can
 * tell when a commit renders a URL the browser no longer shows.
 */
export default function ShallowTraversalLogPage() {
  const search = useSearchParams().toString();
  const [renders, setRenders] = useState(0);

  useLayoutEffect(() => {
    const log = window as Window & { __shallowTraversalLog?: string[] };
    (log.__shallowTraversalLog ??= []).push(
      `${search}|${window.location.search.replace(/^\?/, "")}`,
    );
  });

  return (
    <>
      <p data-testid="traversal-search">search: {search}</p>
      <button
        data-testid="traversal-push"
        onClick={() => window.history.pushState(null, "", "?q=1")}
      >
        push
      </button>
      <Link href="/shallow-test" data-testid="traversal-away">
        away
      </Link>
      <Link href="/shallow-test/params/slow" data-testid="traversal-slow">
        slow
      </Link>
      <button data-testid="traversal-rerender" onClick={() => setRenders(renders + 1)}>
        rerender {renders}
      </button>
    </>
  );
}
