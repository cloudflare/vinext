/**
 * Serialize and coalesce the dev server's watcher-driven route rescans.
 *
 * A pass runs alone. Calls made while it runs share one trailing pass, which
 * starts after it and so reads the files as the last event left them: a burst
 * of structural events (a route removed and restored mid-scan) publishes one
 * fresh result instead of one per event. Each caller's promise settles with
 * the pass that covers it, its failure included, and a failed pass never
 * strands the trailing one.
 *
 * Behavior reference: Next.js's serialize-and-coalesce
 * (server/lib/router-utils, vercel/next.js#102735, after v16.4.6). Ported from
 * cloudflare/vinext#5125 by @MadhurBagdare.
 */
export function createDevRouteRescan(scan: () => Promise<void>): () => Promise<void> {
  let running = false;
  let trailing: Promise<void> | undefined;
  let startTrailing: (() => void) | undefined;

  async function run() {
    running = true;
    try {
      await scan();
    } finally {
      running = false;
      startTrailing?.();
    }
  }

  return () => {
    if (!running) return run();
    return (trailing ??= new Promise<void>((resolve) => {
      startTrailing = () => {
        trailing = undefined;
        startTrailing = undefined;
        resolve(run());
      };
    }));
  };
}
