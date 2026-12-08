/**
 * A duration in seconds as `next build` prints it ("457ms", "3.2s", "45s",
 * "2.5min"). Ported from `durationToString` in
 * packages/next/src/build/duration-to-string.ts.
 */
export function formatCompileDuration(seconds: number): string {
  if (seconds > 120) return `${(seconds / 60).toFixed(1)}min`;
  if (seconds > 40) return `${seconds.toFixed(0)}s`;
  if (seconds > 2) return `${seconds.toFixed(1)}s`;
  return `${(seconds * 1000).toFixed(0)}ms`;
}
