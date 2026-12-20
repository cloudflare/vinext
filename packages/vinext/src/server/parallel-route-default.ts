import { notFound } from "vinext/shims/navigation-errors";

/**
 * Next.js's built-in parallel route default
 * (packages/next/src/client/components/builtin/default.tsx): it fills a slot
 * that has no page for the URL and no default.tsx, and renders not-found.
 * Vinext loads it as the page of a route whose children slot is only the
 * legacy synthetic one (`experimental.explicitParallelRouteChildren: false`).
 */
export default function ParallelRouteDefault(): never {
  notFound();
}
