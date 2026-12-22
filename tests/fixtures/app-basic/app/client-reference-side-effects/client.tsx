"use client";

// Ported from Next.js: test/e2e/app-dir/client-reference-side-effects/app/client.tsx
// @ts-expect-error -- test global
if (typeof window !== "undefined") window.client = true;

export function Component() {
  return <div data-testid="client-sideeffect-component">client component</div>;
}
