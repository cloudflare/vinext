"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, use, useLayoutEffect } from "react";

const cache = new Map<string, Promise<string>>();

function load(q: string): Promise<string> {
  let promise = cache.get(q);
  if (promise === undefined) {
    promise = Promise.resolve(q);
    cache.set(q, promise);
  }
  return promise;
}

function CleanupWriter() {
  useLayoutEffect(
    () => () => {
      window.history.replaceState(null, "", "?q=cleanup");
    },
    [],
  );
  return <p data-testid="action-cleanup-writer">writer</p>;
}

function SearchContent() {
  const q = useSearchParams().get("q");
  const loaded = q === null ? "(none)" : use(load(q));
  return <p data-testid="action-cleanup-loaded">{loaded}</p>;
}

export function ActionCleanup({ done }: { done: boolean }) {
  return (
    <Suspense fallback={<p>Loading...</p>}>{done ? <SearchContent /> : <CleanupWriter />}</Suspense>
  );
}
