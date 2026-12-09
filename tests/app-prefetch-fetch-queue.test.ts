import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type FetchQueue =
  typeof import("../packages/vinext/src/shims/internal/app-prefetch-fetch-queue.js");

async function loadQueue(): Promise<FetchQueue> {
  vi.resetModules();
  return import("../packages/vinext/src/shims/internal/app-prefetch-fetch-queue.js");
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 5; index++) await Promise.resolve();
}

describe("app prefetch fetch queue revalidation cooldown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("holds low- and high-priority prefetches for 300ms after a revalidation", async () => {
    // Next.js: REVALIDATION_COOLDOWN_MS in client/components/segment-cache/scheduler.ts
    const queue = await loadQueue();
    const fetcher = vi.fn(async () => new Response(""));

    queue.startAppPrefetchRevalidationCooldown();
    void queue.scheduleAppPrefetchFetch(fetcher, "low");
    void queue.scheduleAppPrefetchFetch(fetcher, "high");
    const probe = vi.fn(() => "probe");
    const probeResult = queue.runAfterAppPrefetchRevalidationCooldown(probe);
    await flushMicrotasks();
    expect(fetcher).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(299);
    expect(fetcher).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(probe).toHaveBeenCalledTimes(1);
    await expect(probeResult).resolves.toBe("probe");
  });

  it("keeps the concurrency cap when the cooldown releases held prefetches", async () => {
    const queue = await loadQueue();
    const fetcher = vi.fn(() => new Promise<Response>(() => {}));

    queue.startAppPrefetchRevalidationCooldown();
    for (let index = 0; index < 6; index++) {
      void queue.scheduleAppPrefetchFetch(fetcher, "low");
    }
    await vi.advanceTimersByTimeAsync(300);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("restarts the cooldown when another revalidation lands", async () => {
    const queue = await loadQueue();
    const fetcher = vi.fn(async () => new Response(""));

    queue.startAppPrefetchRevalidationCooldown();
    void queue.scheduleAppPrefetchFetch(fetcher, "low");
    await vi.advanceTimersByTimeAsync(200);
    queue.startAppPrefetchRevalidationCooldown();
    await vi.advanceTimersByTimeAsync(200);
    expect(fetcher).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(100);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("reports held prefetches and never promotes them past the cooldown", async () => {
    const queue = await loadQueue();
    const lowFetcher = vi.fn(async () => new Response("low"));
    const highFetcher = vi.fn(async () => new Response("high"));
    const gated = queue.markGatedAppPrefetchFetch(new Promise<Response>(() => {}));

    queue.startAppPrefetchRevalidationCooldown();
    const low = queue.scheduleAppPrefetchFetch(lowFetcher, "low");
    const high = queue.scheduleAppPrefetchFetch(highFetcher, "high");
    await flushMicrotasks();
    expect(queue.isAppPrefetchFetchHeldByRevalidationCooldown(low)).toBe(true);
    expect(queue.isAppPrefetchFetchHeldByRevalidationCooldown(high)).toBe(true);
    expect(queue.isAppPrefetchFetchHeldByRevalidationCooldown(gated)).toBe(true);

    queue.promoteAppPrefetchFetch(low);
    queue.promoteAppPrefetchFetch(high);
    expect(lowFetcher).not.toHaveBeenCalled();
    expect(highFetcher).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(300);
    expect(lowFetcher).toHaveBeenCalledTimes(1);
    expect(highFetcher).toHaveBeenCalledTimes(1);
    expect(queue.isAppPrefetchFetchHeldByRevalidationCooldown(low)).toBe(false);
    expect(queue.isAppPrefetchFetchHeldByRevalidationCooldown(high)).toBe(false);
    expect(queue.isAppPrefetchFetchHeldByRevalidationCooldown(gated)).toBe(false);
  });

  it("drops a held high-priority prefetch that is cancelled", async () => {
    const queue = await loadQueue();
    const fetcher = vi.fn(async () => new Response(""));

    queue.startAppPrefetchRevalidationCooldown();
    const high = queue.scheduleAppPrefetchFetch(fetcher, "high");
    queue.cancelAppPrefetchFetch(high);
    await expect(high).rejects.toBeDefined();

    await vi.advanceTimersByTimeAsync(300);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("drops held prefetches that are no longer wanted when the cooldown ends", async () => {
    const queue = await loadQueue();
    const fetcher = vi.fn(async () => new Response(""));
    let wanted = true;

    queue.startAppPrefetchRevalidationCooldown();
    const low = queue.scheduleAppPrefetchFetch(fetcher, "low", () => wanted);
    const high = queue.scheduleAppPrefetchFetch(fetcher, "high", () => wanted);
    const cancelled = queue.scheduleAppPrefetchFetch(fetcher, "high");
    const outcomes = Promise.allSettled([low, high, cancelled]);
    queue.cancelQueuedAppPrefetchFetch(cancelled);
    wanted = false;

    await vi.advanceTimersByTimeAsync(300);
    const results = await outcomes;
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("checks the cooldown when an out-of-queue prefetch is sent, not before", async () => {
    const queue = await loadQueue();
    const send = vi.fn(async () => new Response(""));

    // The caller's own async work (building the request URL) runs first.
    const sent = Promise.resolve().then(() => queue.runAfterAppPrefetchRevalidationCooldown(send));
    queue.startAppPrefetchRevalidationCooldown();
    await flushMicrotasks();
    expect(send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(300);
    expect(send).toHaveBeenCalledTimes(1);
    await expect(sent).resolves.toBeInstanceOf(Response);
  });

  it("sends prefetches immediately without a revalidation", async () => {
    const queue = await loadQueue();
    const fetcher = vi.fn(async () => new Response(""));

    void queue.scheduleAppPrefetchFetch(fetcher, "high");
    void queue.scheduleAppPrefetchFetch(fetcher, "low");
    void queue.runAfterAppPrefetchRevalidationCooldown(fetcher);
    // An out-of-queue prefetch is sent in the same task as the check.
    expect(fetcher).toHaveBeenCalledTimes(2);
    await flushMicrotasks();
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});

// Ported from Next.js:
// test/e2e/app-dir/segment-cache/prefetch-scheduling/prefetch-scheduling.test.ts
// The scheduler runs the most recently hovered link's task first, then the
// most recently scheduled ones (compareQueuePriority in scheduler.ts), and lets
// the hovered link exceed the default limit of 4 requests (hasNetworkBandwidth).
describe("app prefetch fetch queue priority", () => {
  function track(queue: FetchQueue) {
    const started: string[] = [];
    const releases = new Map<string, () => void>();
    const schedule = (
      name: string,
      priority: "low" | "high",
      sortId?: number,
      phase?: Parameters<FetchQueue["scheduleAppPrefetchFetch"]>[4],
    ): Promise<Response> =>
      queue.scheduleAppPrefetchFetch(
        () => {
          started.push(name);
          return new Promise<Response>((resolve) => {
            releases.set(name, () => {
              const response = new Response(name);
              resolve(response);
              void Promise.resolve().then(() => queue.releaseAppPrefetchFetchSlot(response));
            });
          });
        },
        priority,
        undefined,
        sortId,
        phase,
      );
    return { releases, schedule, started };
  }

  // compareQueuePriority (scheduler.ts:2695-2716): at the same priority, a
  // route tree runs before an App Shell, and an App Shell before the rest,
  // whatever order they were scheduled in.
  it("sends a queued route tree before newer segment requests", async () => {
    const queue = await loadQueue();
    const { releases, schedule, started } = track(queue);

    for (const name of ["a", "b", "c", "d"]) void schedule(name, "low");
    await flushMicrotasks();
    void schedule("tree", "low", undefined, queue.APP_PREFETCH_PHASE_ROUTE_TREE);
    void schedule("shell", "low", undefined, queue.APP_PREFETCH_PHASE_SHELL);
    void schedule("segment", "low");
    await flushMicrotasks();

    for (const name of ["a", "b", "c"]) {
      releases.get(name)!();
      await flushMicrotasks();
    }
    expect(started.slice(4)).toEqual(["tree", "shell", "segment"]);
  });

  it("sends the most recently scheduled queued prefetch first", async () => {
    const queue = await loadQueue();
    const { releases, schedule, started } = track(queue);

    for (const name of ["1", "2", "3", "4", "5", "6", "7"]) {
      void schedule(name, "low");
      await flushMicrotasks();
    }
    expect(started).toEqual(["1", "2", "3", "4"]);

    releases.get("1")!();
    await flushMicrotasks();
    expect(started.at(-1)).toBe("7");
  });

  it("orders queued prefetches by the sort IDs they were given", async () => {
    const queue = await loadQueue();
    const { releases, schedule, started } = track(queue);
    // Links that entered the viewport together take their IDs in reverse, so
    // the one nearest the top of the document runs first.
    const ids = [3, 2, 1].map(() => queue.allocateAppPrefetchSortId());
    for (const name of ["a", "b", "c", "d"]) void schedule(name, "low");
    void schedule("top", "low", ids[2]);
    void schedule("middle", "low", ids[1]);
    void schedule("bottom", "low", ids[0]);
    await flushMicrotasks();
    expect(new Set(started)).toEqual(new Set(["a", "b", "c", "d"]));

    for (const name of ["a", "b", "c"]) {
      releases.get(name)!();
      await flushMicrotasks();
    }
    expect(started.slice(4)).toEqual(["top", "middle", "bottom"]);
  });

  it("lets a hovered link's prefetch exceed the default limit, up to the hover limit", async () => {
    const queue = await loadQueue();
    const { schedule, started } = track(queue);

    for (let index = 0; index < 4; index++) void schedule(`low-${index}`, "low");
    await flushMicrotasks();
    void schedule("queued", "low");
    // Sent in the same task, past the 4 default slots.
    void schedule("hover", "high");
    expect(started.at(-1)).toBe("hover");
    for (let index = 0; index < 7; index++) void schedule(`hover-${index}`, "high");
    // 12 requests in flight: the next hover waits like the default ones.
    void schedule("hover-over-limit", "high");
    await flushMicrotasks();
    expect(started).toHaveLength(12);
    expect(started).not.toContain("hover-over-limit");
    expect(started).not.toContain("queued");
  });

  it("moves a queued prefetch ahead when its link is hovered", async () => {
    const queue = await loadQueue();
    const { releases, schedule, started } = track(queue);

    // The queue runs the most recently scheduled request first (Next.js's
    // compareQueuePriority, scheduler.ts:2695-2716), so the four that fill
    // the default slots start before the two that wait are scheduled.
    for (let index = 0; index < 4; index++) void schedule(`low-${index}`, "low");
    await flushMicrotasks();
    const six = schedule("6", "low");
    void schedule("5", "low");
    await flushMicrotasks();
    expect(started).toHaveLength(4);
    expect(started).not.toContain("6");

    // The hover bandwidth has room, so the bumped request is sent at once.
    queue.bumpAppPrefetchFetch(six, "high");
    await flushMicrotasks();
    expect(started.at(-1)).toBe("6");

    releases.get("low-0")!();
    releases.get("6")!();
    await flushMicrotasks();
    expect(started.at(-1)).toBe("5");
  });

  it("keeps the hover priority only for the most recently hovered link", async () => {
    const queue = await loadQueue();
    const { releases, schedule, started } = track(queue);

    // Fill the hover bandwidth so hovered requests stay queued.
    for (let index = 0; index < 12; index++) void schedule(`busy-${index}`, "high");
    void schedule("older", "low");
    const six = schedule("6", "low");
    const seven = schedule("7", "low");
    void schedule("8", "low");
    await flushMicrotasks();
    queue.bumpAppPrefetchFetch(six, "high");
    queue.bumpAppPrefetchFetch(seven, "high");

    // Only the latest hover may use the hover bandwidth.
    releases.get("busy-0")!();
    await flushMicrotasks();
    expect(started.at(-1)).toBe("7");
    // The previous hover went back to the default priority but stays ahead
    // of the requests scheduled before it.
    for (let index = 1; index < 10; index++) releases.get(`busy-${index}`)!();
    await flushMicrotasks();
    expect(started.at(-1)).toBe("6");
  });

  it("doesn't move a prefetch that was already sent", async () => {
    const queue = await loadQueue();
    const { schedule, started } = track(queue);

    const first = schedule("first", "low");
    await flushMicrotasks();
    queue.bumpAppPrefetchFetch(first, "high");
    await flushMicrotasks();
    expect(started).toEqual(["first"]);
  });
});
