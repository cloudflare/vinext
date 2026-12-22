// A private folder is not a route, so Next.js never analyses this module's
// segment config, even though it is named like a page.
"use client";

export const prefetch = "not-a-segment-config";

export function PrivateWidget() {
  return <p id="private-widget">Private page-named component</p>;
}
