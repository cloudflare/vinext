export type HydrationCachePublication = {
  commit(): void;
  complete(): void;
  detach(): void;
  fail(): void;
  publish(publishCandidate: () => () => void): void;
};

export function createHydrationCachePublication(): HydrationCachePublication {
  let state: "pending" | "committed" | "complete" | "invalidated" = "pending";
  // Whether BrowserRoot's layout effect is currently set up. In development,
  // React StrictMode replays it as setup, cleanup, setup, so a detach can be
  // followed by another commit of the same tree.
  let attached = false;
  let pendingPublication: (() => () => void) | null = null;
  let publishedCandidate: (() => () => void) | null = null;
  let invalidatePublishedCandidate: (() => void) | null = null;

  const publishPendingCandidate = () => {
    if (!attached || (state !== "committed" && state !== "complete")) return;
    if (pendingPublication === null) return;
    const publishCandidate = pendingPublication;
    pendingPublication = null;
    publishedCandidate = publishCandidate;
    invalidatePublishedCandidate = publishCandidate();
  };

  const invalidate = () => {
    state = "invalidated";
    attached = false;
    pendingPublication = null;
    publishedCandidate = null;
    invalidatePublishedCandidate?.();
    invalidatePublishedCandidate = null;
  };

  return {
    commit() {
      if (state === "invalidated") return;
      attached = true;
      if (state === "pending") {
        state = "committed";
      }
      publishPendingCandidate();
    },
    complete() {
      if (state === "committed") {
        state = "complete";
      }
    },
    // BrowserRoot's layout effect cleanup. Withdraw the published candidate,
    // but keep it so a StrictMode replay of the effect setup (the next
    // commit()) publishes it again. After a real unmount no commit follows,
    // so the candidate stays withdrawn.
    detach() {
      if (state === "invalidated" || !attached) return;
      attached = false;
      invalidatePublishedCandidate?.();
      invalidatePublishedCandidate = null;
      if (pendingPublication === null) {
        pendingPublication = publishedCandidate;
      }
      publishedCandidate = null;
    },
    fail() {
      if (state === "complete" || state === "invalidated") return;
      invalidate();
    },
    publish(publishCandidate) {
      if (state === "invalidated") return;
      pendingPublication = publishCandidate;
      publishPendingCandidate();
    },
  };
}
