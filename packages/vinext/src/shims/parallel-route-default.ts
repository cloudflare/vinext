/**
 * Ported from Next.js's built-in parallel route default:
 *   https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/client/components/builtin/default.tsx
 *
 * A layout's `children` slot renders this when nothing matches it and the
 * layout's folder has no default.tsx, so the route renders its not-found UI.
 */
import { notFound } from "./navigation-errors.js";

export default function ParallelRouteDefault(): never {
  notFound();
}
