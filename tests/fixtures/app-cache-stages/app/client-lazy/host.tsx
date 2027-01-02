"use client";
import { lazy, Suspense } from "react";

// Next.js canary tracks each import() of its SSR layer and waits for them
// before its final client prerender, so the loaded component is in the shell.
const Widget = lazy(() => import("./widget"));

export function LazyHost() {
  return (
    <Suspense fallback={<p>client lazy loading</p>}>
      <Widget />
    </Suspense>
  );
}
