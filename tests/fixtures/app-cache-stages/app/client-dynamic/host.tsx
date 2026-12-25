"use client";
import dynamic from "next/dynamic";

// Next.js canary waits for the dynamic import()s of Client Components before
// its final client prerender, so the loaded component is in the static shell.
const Widget = dynamic(() => import("./widget"), {
  loading: () => <p>client dynamic loading</p>,
});

export function DynamicHost() {
  return <Widget />;
}
