/**
 * Issue #4162: revalidations a Route Handler queues after it has already
 * returned a streaming Response must still be flushed before the response is
 * considered closed, and after() callbacks must observe the flushed state.
 *
 * The late calls go through the public next/cache API from the stream's own
 * async continuation (start, pull or cancel). Nothing here calls the internal
 * queue or drain helpers, and no request state is written directly. The only
 * white-box observation is reading queue sizes to prove two requests do not
 * mix.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { executeAppRouteHandler } from "../packages/vinext/src/server/app-route-handler-execution.js";
import { setHeadersAccessPhase, setHeadersContext } from "../packages/vinext/src/shims/headers.js";
import {
  MemoryCacheHandler,
  getDataCacheHandler,
  setDataCacheHandler,
} from "../packages/vinext/src/shims/cache-handler.js";
import {
  DefaultCdnCacheAdapter,
  getCdnCacheAdapter,
  setCdnCacheAdapter,
} from "../packages/vinext/src/shims/cdn-cache.js";
import {
  closeAfterResponse,
  closeAfterResponseWithBody,
  createRequestContext,
  getRequestContext,
  isInsideUnifiedScope,
  runWithRequestContext,
  type UnifiedRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";
import { getRequestExecutionContext } from "../packages/vinext/src/shims/request-context.js";
import { after } from "../packages/vinext/src/shims/server.js";
import { revalidateTag } from "../packages/vinext/src/shims/cache.js";
import type { FetchDedupeEntry } from "../packages/vinext/src/shims/fetch-cache-state.js";

const encoder = new TextEncoder();
const gates: Array<{ promise: Promise<void>; resolve: () => void }> = [];

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  gates.push({ promise, resolve });
  return { promise, resolve };
}

/** Cross a few macrotask turns without depending on wall-clock time. */
type Captured<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Attach a rejection handler at the moment the operation starts. */
function capture<T>(promise: Promise<T>): Promise<Captured<T>> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error }),
  );
}

async function turns(count = 6): Promise<void> {
  for (let i = 0; i < count; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function waitForCondition(predicate: () => boolean): Promise<void> {
  await vi.waitFor(() => expect(predicate()).toBe(true), { interval: 2 });
}

type TagControl = {
  gate: Promise<void>;
  fail?: boolean;
};

type Recorded = {
  afterContextIsRequest: boolean;
  afterEntry: unknown;
  afterRan: number;
  afterRanA: number;
  afterRanB: number;
  cdnCalls: string[][];
  cdnContextIsRequest: boolean[];
  dataCalls: string[];
  events: string[];
};

let previousHandler: ReturnType<typeof getDataCacheHandler> | undefined;
let previousAdapter: ReturnType<typeof getCdnCacheAdapter> | undefined;

afterEach(async () => {
  // Let work held by a failing assertion settle against the adapter it
  // started with, so it cannot leak into the next test.
  for (const gate of gates.splice(0)) gate.resolve();
  await turns(8);
  if (previousHandler) setDataCacheHandler(previousHandler);
  if (previousAdapter) setCdnCacheAdapter(previousAdapter);
});

function makeRecorded(): Recorded {
  return {
    afterContextIsRequest: false,
    afterEntry: undefined,
    afterRan: 0,
    afterRanA: 0,
    afterRanB: 0,
    cdnCalls: [],
    cdnContextIsRequest: [],
    dataCalls: [],
    events: [],
  };
}

/**
 * One global cache handler for the whole test, dispatching per tag and
 * keeping per-tag gates. Swapping the global handler mid-test would make an
 * already-started request await the other request's gate.
 */
function installCache(
  recorded: Recorded,
  controls: Map<string, TagControl>,
  options: { cdnFail?: boolean; cdnGate?: Promise<void>; expectedContext?: unknown } = {},
) {
  const inner = new MemoryCacheHandler();
  previousHandler = getDataCacheHandler();
  setDataCacheHandler({
    get: inner.get.bind(inner),
    set: inner.set.bind(inner),
    async revalidateTag(tags, durations) {
      const list = Array.isArray(tags) ? tags : [tags];
      for (const tag of list) {
        const control = controls.get(tag) ?? { gate: Promise.resolve() };
        recorded.dataCalls.push(tag);
        recorded.events.push(`data-start:${tag}`);
        await control.gate;
        if (control.fail) {
          recorded.events.push(`data-fail:${tag}`);
          throw new Error(`data invalidation failed for ${tag}`);
        }
        await inner.revalidateTag(tag, durations);
        recorded.events.push(`data-end:${tag}`);
      }
    },
  });
  previousAdapter = getCdnCacheAdapter();
  setCdnCacheAdapter(
    Object.assign(new DefaultCdnCacheAdapter(), {
      async revalidateTag(tags: string | string[]) {
        const list = Array.isArray(tags) ? tags : [tags];
        recorded.events.push(`cdn-start:${list.join(",")}`);
        recorded.cdnContextIsRequest.push(getRequestExecutionContext() === options.expectedContext);
        if (options.cdnGate) await options.cdnGate;
        if (options.cdnFail) {
          recorded.events.push("cdn-fail");
          throw new Error("cdn purge failed");
        }
        recorded.cdnCalls.push(list);
        recorded.events.push(`cdn-end:${list.join(",")}`);
      },
    }),
  );
  return inner;
}

type Harness = {
  ctx: UnifiedRequestContext;
  records: Promise<unknown>[];
};

function makeHarness(): Harness {
  const records: Promise<unknown>[] = [];
  const ctx = createRequestContext({
    executionContext: {
      waitUntil(promise: Promise<unknown>) {
        records.push(promise);
      },
      passThroughOnException() {},
    },
    requestSignal: null,
  });
  return { ctx, records };
}

function options(
  handlerFn: () => Response | Promise<Response>,
  harness: Harness,
  overrides: Partial<Parameters<typeof executeAppRouteHandler>[0]> = {},
): Parameters<typeof executeAppRouteHandler>[0] {
  let dynamicUsage = false;
  return {
    buildPageCacheTags: (pathname, extra) => [pathname, ...extra],
    cleanPathname: "/api/stream-revalidate",
    // The App Router entry's real clear callback: clears headers/navigation.
    clearRequestContext: () => setHeadersContext(null),
    consumeDynamicUsage: () => {
      const used = dynamicUsage;
      dynamicUsage = false;
      return used;
    },
    executionContext: harness.ctx.executionContext,
    getAndClearPendingCookies: () => [],
    getCollectedFetchTags: () => [],
    getDraftModeCookieHeader: () => null,
    handler: { dynamic: "force-dynamic", revalidate: 60 },
    handlerFn,
    isAutoHead: false,
    isProduction: true,
    isrRouteKey: (pathname) => "route:" + pathname,
    async isrSet() {},
    markDynamicUsage: () => {
      dynamicUsage = true;
    },
    method: "GET",
    middlewareContext: { headers: null, status: null },
    params: null,
    reportRequestError() {},
    request: new Request("https://example.com/api/stream-revalidate"),
    revalidateSeconds: 60,
    routePattern: "/api/stream-revalidate",
    setHeadersAccessPhase,
    ...overrides,
  } as Parameters<typeof executeAppRouteHandler>[0];
}

/** Run the real execution chain; the caller wraps the body at the real scope. */
function executeOnly(
  harness: Harness,
  handlerFn: () => Response | Promise<Response>,
  overrides: Partial<Parameters<typeof executeAppRouteHandler>[0]> = {},
) {
  return runWithRequestContext(harness.ctx, () =>
    executeAppRouteHandler(options(handlerFn, harness, overrides)),
  );
}

async function seedTaggedEntry(inner: MemoryCacheHandler, key: string, tag: string): Promise<void> {
  await inner.set(
    key,
    {
      kind: "FETCH",
      data: { headers: {}, body: key + "-v1", url: "https://example.test/" + key },
      tags: [tag],
      revalidate: 60,
    },
    { tags: [tag] },
  );
}

async function readBody(response: Response): Promise<string> {
  const reader = response.body!.getReader();
  const chunks: string[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return chunks.join("");
    chunks.push(new TextDecoder().decode(value));
  }
}

/** A second, independent request that reads the shared data cache. */
async function readEntryAfterResponse(): Promise<{ hasEntry: boolean }> {
  const harness = makeHarness();
  const response = await runWithRequestContext(harness.ctx, () =>
    executeAppRouteHandler(
      options(async () => {
        const entry = await getDataCacheHandler().get("entry");
        return Response.json({ hasEntry: entry !== null });
      }, harness),
    ),
  );
  return (await response.json()) as { hasEntry: boolean };
}

describe("Route Handler revalidations queued during a streamed response (#4162)", () => {
  it("holds the response end and after() until late data + CDN work settles", async () => {
    const recorded = makeRecorded();
    const dataGate = deferred();
    const cdnGate = deferred();
    const producerContinue = deferred();
    const afterDone = deferred();
    const controls = new Map([["late", { gate: dataGate.promise }]]);
    const harness = makeHarness();
    const inner = installCache(recorded, controls, {
      cdnGate: cdnGate.promise,
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");

    const raw = await executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encoder.encode("first"));
              await producerContinue.promise;
              recorded.events.push("revalidate");
              revalidateTag("late");
              after(async () => {
                recorded.afterRan += 1;
                recorded.afterContextIsRequest =
                  isInsideUnifiedScope() && getRequestContext() === harness.ctx;
                recorded.events.push("after");
                recorded.afterEntry = await inner.get("entry");
                afterDone.resolve();
              });
              controller.enqueue(encoder.encode("second"));
              controller.close();
            },
          }),
        ),
    );
    // The real entry wraps the response after the request scope returns.
    const response = closeAfterResponseWithBody(raw, harness.ctx);
    const reader = response.body!.getReader();
    const first = await reader.read();
    recorded.events.push("first-read");
    expect(new TextDecoder().decode(first.value)).toBe("first");
    producerContinue.resolve();
    await waitForCondition(() => recorded.dataCalls.length === 1);

    expect(new TextDecoder().decode((await reader.read()).value)).toBe("second");
    let doneSettled = false;
    const doneRead = reader.read().then((result) => {
      doneSettled = true;
      return result;
    });
    await turns(3);

    // The response must not appear ended while both caches still run.
    expect(doneSettled).toBe(false);
    expect(recorded.afterRan).toBe(0);
    // At this point a read still sees the old entry...
    expect(await inner.get("entry")).not.toBeNull();

    dataGate.resolve();
    await waitForCondition(() => recorded.events.includes("cdn-start:late"));
    // ...data invalidation ended, but the CDN purge and after() are still held.
    expect(await inner.get("entry")).toBeNull();
    expect(recorded.afterRan).toBe(0);
    cdnGate.resolve();
    const done = await doneRead;
    expect(done.done).toBe(true);
    await afterDone.promise;

    const readAfterEnd = await readEntryAfterResponse();
    expect(readAfterEnd.hasEntry).toBe(false);

    expect(recorded.afterContextIsRequest).toBe(true);
    expect(recorded.afterEntry).toBeNull();
    expect(await inner.get("entry")).toBeNull();
    expect(recorded.dataCalls).toEqual(["late"]);
    expect(recorded.cdnCalls).toEqual([["late"]]);
    expect(recorded.cdnContextIsRequest).toEqual([true]);
    expect(recorded.events.indexOf("first-read")).toBeLessThan(
      recorded.events.indexOf("revalidate"),
    );
    expect(recorded.events.indexOf("data-end:late")).toBeLessThan(
      recorded.events.indexOf("cdn-start:late"),
    );
    expect(recorded.events.indexOf("cdn-end:late")).toBeLessThan(recorded.events.indexOf("after"));
    // One waitUntil for the invalidate+purge promise, one for after().
    expect(harness.records).toHaveLength(2);
    expect(harness.records[0]).not.toBe(harness.records[1]);
    await Promise.all(harness.records);
  });

  it("control: an early revalidateTag is drained before the response returns", async () => {
    const recorded = makeRecorded();
    const dataGate = deferred();
    const cdnGate = deferred();
    const afterDone = deferred();
    const controls = new Map([["late", { gate: dataGate.promise }]]);
    const harness = makeHarness();
    const inner = installCache(recorded, controls, {
      cdnGate: cdnGate.promise,
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");

    const pending = executeOnly(harness, () => {
      revalidateTag("late");
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            after(async () => {
              recorded.afterRan += 1;
              recorded.afterContextIsRequest =
                isInsideUnifiedScope() && getRequestContext() === harness.ctx;
              recorded.afterEntry = await inner.get("entry");
              afterDone.resolve();
            });
            controller.enqueue(encoder.encode("done"));
            controller.close();
          },
        }),
      );
    });
    await waitForCondition(() => recorded.dataCalls.length === 1);
    dataGate.resolve();
    await waitForCondition(() => recorded.events.includes("cdn-start:late"));
    cdnGate.resolve();
    const raw = await pending;
    expect(await inner.get("entry")).toBeNull();

    const response = closeAfterResponseWithBody(raw, harness.ctx);
    expect(await readBody(response)).toBe("done");
    await afterDone.promise;
    expect(recorded.afterContextIsRequest).toBe(true);
    expect(recorded.afterEntry).toBeNull();
    expect(recorded.cdnCalls).toEqual([["late"]]);
    expect(recorded.cdnContextIsRequest).toEqual([true]);
  });

  it("control: no revalidation leaves the tagged entry and the adapter untouched", async () => {
    const recorded = makeRecorded();
    const controls = new Map<string, TagControl>();
    const harness = makeHarness();
    const inner = installCache(recorded, controls);
    await seedTaggedEntry(inner, "entry", "late");

    const raw = await executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode("only"));
              controller.close();
            },
          }),
        ),
    );
    const response = closeAfterResponseWithBody(raw, harness.ctx);
    expect(await readBody(response)).toBe("only");
    expect(await inner.get("entry")).not.toBeNull();
    expect(recorded.cdnCalls).toEqual([]);
    expect(recorded.dataCalls).toEqual([]);
    expect(harness.records).toHaveLength(0);
  });

  it("drains the explicit context while another request is the ambient ALS", async () => {
    const recorded = makeRecorded();
    const gateA = deferred();
    const gateB = deferred();
    const cdnGateA = deferred();
    const cdnGateB = deferred();
    const continueA = deferred();
    const continueB = deferred();
    const afterA = deferred();
    const afterB = deferred();
    const controls = new Map([
      ["tagA", { gate: gateA.promise }],
      ["tagB", { gate: gateB.promise }],
    ]);
    const harnessA = makeHarness();
    const harnessB = makeHarness();
    // One handler, two tags, two gates: no global swap mid-request.
    const inner = installCache(recorded, controls, {
      expectedContext: harnessA.ctx.executionContext,
    });
    // CDN calls need per-request gates; the adapter records the context it saw.
    let cdnPhase: "A" | "B" = "A";
    setCdnCacheAdapter(
      Object.assign(new DefaultCdnCacheAdapter(), {
        async revalidateTag(tags: string | string[]) {
          const list = Array.isArray(tags) ? tags : [tags];
          const phase = cdnPhase;
          recorded.events.push(`cdn-start:${phase}:${list.join(",")}`);
          recorded.cdnContextIsRequest.push(
            getRequestExecutionContext() ===
              (phase === "A" ? harnessA.ctx.executionContext : harnessB.ctx.executionContext),
          );
          await (phase === "A" ? cdnGateA.promise : cdnGateB.promise);
          recorded.cdnCalls.push(list);
          recorded.events.push(`cdn-end:${phase}:${list.join(",")}`);
        },
      }),
    );
    await seedTaggedEntry(inner, "entryA", "tagA");
    await seedTaggedEntry(inner, "entryB", "tagB");

    const rawA = await executeOnly(
      harnessA,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encoder.encode("A-first"));
              await continueA.promise;
              revalidateTag("tagA");
              after(async () => {
                recorded.afterRanA += 1;
                recorded.afterContextIsRequest =
                  isInsideUnifiedScope() && getRequestContext() === harnessA.ctx;
                recorded.afterEntry = await inner.get("entryA");
                afterA.resolve();
              });
              controller.enqueue(encoder.encode("A-second"));
              controller.close();
            },
          }),
        ),
    );
    const responseA = closeAfterResponseWithBody(rawA, harnessA.ctx);

    const rawB = await executeOnly(
      harnessB,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encoder.encode("B-first"));
              await continueB.promise;
              revalidateTag("tagB");
              after(async () => {
                recorded.afterRanB += 1;
                recorded.afterEntry = await inner.get("entryB");
                afterB.resolve();
              });
              controller.enqueue(encoder.encode("B-second"));
              controller.close();
            },
          }),
        ),
    );
    const responseB = closeAfterResponseWithBody(rawB, harnessB.ctx);

    const readerA = responseA.body!.getReader();
    await readerA.read();
    continueA.resolve();
    await waitForCondition(() => recorded.dataCalls.includes("tagA"));

    const readerB = responseB.body!.getReader();
    await readerB.read();
    continueB.resolve();
    await waitForCondition(() => recorded.dataCalls.includes("tagB"));
    expect(harnessA.ctx.pendingRevalidations.size).toBe(1);
    expect(harnessB.ctx.pendingRevalidations.size).toBe(1);

    // Drive A's body to its end first: the wrapper's drain starts there and
    // the response's done is held until the invalidation finishes.
    await readerA.read(); // A-second
    const doneA = readerA.read();
    // Close A while B's context is the ambient one and B has a live queue.
    const closeA = runWithRequestContext(harnessB.ctx, () => closeAfterResponse(harnessA.ctx));
    await vi.waitFor(() => expect(harnessA.ctx.pendingRevalidations.size).toBe(0), {
      interval: 2,
    });
    expect(harnessA.ctx.pendingRevalidations.size).toBe(0);
    expect(harnessB.ctx.pendingRevalidations.size).toBe(1);
    expect(recorded.afterRan).toBe(0);

    gateA.resolve();
    await waitForCondition(() => recorded.events.includes("cdn-start:A:tagA"));
    cdnGateA.resolve();
    await doneA;
    await closeA;
    await afterA.promise;
    expect(recorded.afterContextIsRequest).toBe(true);
    expect(recorded.afterEntry).toBeNull();
    expect(await inner.get("entryA")).toBeNull();
    expect(await inner.get("entryB")).not.toBeNull();
    expect(recorded.afterRanA).toBe(1);
    expect(recorded.afterRanB).toBe(0);

    expect(harnessB.ctx.pendingRevalidations.size).toBe(1);
    cdnPhase = "B";
    gateB.resolve();
    await waitForCondition(() => recorded.events.includes("cdn-start:B:tagB"));
    cdnGateB.resolve();
    await readerB.read();
    await readerB.read();
    await afterB.promise;
    expect(recorded.afterEntry).toBeNull();
    expect(await inner.get("entryB")).toBeNull();
    expect(recorded.afterRanA).toBe(1);
    expect(recorded.afterRanB).toBe(1);
  });

  it("does not start after() registered while the close drain is waiting", async () => {
    const recorded = makeRecorded();
    const dataGate = deferred();
    const producerContinue = deferred();
    const lateAfterDone = deferred();
    const controls = new Map([["late", { gate: dataGate.promise }]]);
    const harness = makeHarness();
    const inner = installCache(recorded, controls, {
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");

    const raw = await executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encoder.encode("first"));
              await producerContinue.promise;
              revalidateTag("late");
              controller.enqueue(encoder.encode("second"));
              controller.close();
            },
          }),
        ),
    );
    const response = closeAfterResponseWithBody(raw, harness.ctx);
    const reader = response.body!.getReader();
    await reader.read();
    producerContinue.resolve();
    await reader.read();
    const doneRead = reader.read();
    await waitForCondition(() => harness.ctx.pendingRevalidations.size === 0);

    // responseClosed is still false: a callback registered now is queued.
    await runWithRequestContext(harness.ctx, () => {
      after(() => {
        recorded.afterRan += 1;
        lateAfterDone.resolve();
      });
    });
    await turns(2);
    expect(recorded.afterRan).toBe(0);

    dataGate.resolve();
    await doneRead;
    await lateAfterDone.promise;
    expect(recorded.afterRan).toBe(1);
  });

  it("re-entrant close starts callbacks once and settles every caller", async () => {
    const recorded = makeRecorded();
    const dataGate = deferred();
    const producerContinue = deferred();
    const afterDone = deferred();
    const controls = new Map([["late", { gate: dataGate.promise }]]);
    const harness = makeHarness();
    const inner = installCache(recorded, controls, {
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");

    const raw = await executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encoder.encode("first"));
              await producerContinue.promise;
              revalidateTag("late");
              after(() => {
                recorded.afterRan += 1;
                afterDone.resolve();
              });
              controller.enqueue(encoder.encode("second"));
              controller.close();
            },
          }),
        ),
    );
    const response = closeAfterResponseWithBody(raw, harness.ctx);
    const reader = response.body!.getReader();
    await reader.read();
    producerContinue.resolve();
    await reader.read();
    const doneRead = reader.read();

    const first = closeAfterResponse(harness.ctx);
    const second = closeAfterResponse(harness.ctx);
    dataGate.resolve();
    await Promise.all([first, second, doneRead, afterDone.promise]);
    await turns(2);
    expect(recorded.afterRan).toBe(1);
  });

  it.each([{ mode: "cancel" as const }, { mode: "error" as const }])(
    "$mode: after() waits for a revalidation queued by the source $mode",
    async ({ mode }) => {
      const recorded = makeRecorded();
      const dataGate = deferred();
      const cdnGate = deferred();
      const producerContinue = deferred();
      const producerHold = deferred();
      const afterDone = deferred();
      const controls = new Map([["late", { gate: dataGate.promise }]]);
      const harness = makeHarness();
      const inner = installCache(recorded, controls, {
        cdnGate: cdnGate.promise,
        expectedContext: harness.ctx.executionContext,
      });
      await seedTaggedEntry(inner, "entry", "late");

      const lateWork = () => {
        revalidateTag("late");
        after(async () => {
          recorded.afterRan += 1;
          recorded.afterContextIsRequest =
            isInsideUnifiedScope() && getRequestContext() === harness.ctx;
          recorded.afterEntry = await inner.get("entry");
          afterDone.resolve();
        });
      };

      const raw = await executeOnly(
        harness,
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              async start(controller) {
                controller.enqueue(encoder.encode("first"));
                if (mode === "cancel") {
                  await producerHold.promise; // keep open until cancel
                  return;
                }
                await producerContinue.promise;
                lateWork();
                controller.error(new Error("stream failed"));
              },
              cancel() {
                if (mode === "cancel") lateWork();
              },
            }),
          ),
      );
      const response = closeAfterResponseWithBody(raw, harness.ctx);
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
      const operation =
        mode === "cancel" ? capture(reader.cancel("client gone")) : capture(reader.read());
      if (mode === "error") producerContinue.resolve();

      await waitForCondition(() => recorded.dataCalls.includes("late"));
      await turns(2);
      expect(recorded.afterRan).toBe(0);

      dataGate.resolve();
      await waitForCondition(() => recorded.events.includes("cdn-start:late"));
      expect(recorded.afterRan).toBe(0);
      cdnGate.resolve();

      const outcome = await operation;
      if (mode === "cancel") {
        expect(outcome.ok).toBe(true);
      } else {
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(String(outcome.error)).toContain("stream failed");
      }
      await afterDone.promise;
      expect(recorded.afterContextIsRequest).toBe(true);
      expect(recorded.afterEntry).toBeNull();
      expect(await inner.get("entry")).toBeNull();
      expect(recorded.cdnCalls).toEqual([["late"]]);
      expect(recorded.cdnContextIsRequest).toEqual([true]);
    },
  );

  it("propagates an async source cancel rejection after the close drain", async () => {
    const harness = makeHarness();
    const recorded = makeRecorded();
    const dataGate = deferred();
    const cancelStarted = deferred();
    const permit = deferred();
    const afterDone = deferred();
    const controls = new Map([["late", { gate: dataGate.promise }]]);
    const inner = installCache(recorded, controls, {
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");

    const raw = await executeOnly(harness, () => {
      after(async () => {
        recorded.afterRan += 1;
        recorded.afterEntry = await inner.get("entry");
        afterDone.resolve();
      });
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            start(controller) {
              controller.enqueue(encoder.encode("first"));
            },
            async cancel() {
              cancelStarted.resolve();
              await permit.promise;
              revalidateTag("late");
              throw new Error("cancel failed");
            },
          },
          { highWaterMark: 0 },
        ),
      );
    });
    const response = closeAfterResponseWithBody(raw, harness.ctx);
    const reader = response.body!.getReader();
    await reader.read();
    const cancelled = capture(reader.cancel("left"));
    await cancelStarted.promise;
    permit.resolve();
    await waitForCondition(() => recorded.dataCalls.includes("late"));
    dataGate.resolve();

    const outcome = await cancelled;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(String(outcome.error)).toContain("cancel failed");
    await afterDone.promise;
    expect(recorded.afterRan).toBe(1);
    expect(await inner.get("entry")).toBeNull();
  });

  it("settles cancel only after the refresh queued at cancel time", async () => {
    const harness = makeHarness();
    const recorded = makeRecorded();
    const dataGate = deferred();
    const controls = new Map([["late", { gate: dataGate.promise }]]);
    const inner = installCache(recorded, controls, {
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");

    const raw = await executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              start(controller) {
                controller.enqueue(encoder.encode("first"));
              },
              cancel() {
                revalidateTag("late");
              },
            },
            { highWaterMark: 0 },
          ),
        ),
    );
    const response = closeAfterResponseWithBody(raw, harness.ctx);
    const reader = response.body!.getReader();
    await reader.read();
    let settled = false;
    const cancelled = capture(reader.cancel("client gone")).then((result) => {
      settled = true;
      return result;
    });
    await waitForCondition(() => recorded.dataCalls.includes("late"));
    await turns(20);
    expect(settled).toBe(false);
    dataGate.resolve();
    const outcome = await cancelled;
    expect(outcome.ok).toBe(true);
    expect(await inner.get("entry")).toBeNull();
  });

  it("passes the original cancel reason before the first read", async () => {
    const harness = makeHarness();
    const recorded = makeRecorded();
    const controls = new Map<string, TagControl>();
    const inner = installCache(recorded, controls, {
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");
    const reason = new Error("client aborted before the first read");
    let seenReason: unknown;

    const raw = await executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              start(controller) {
                controller.enqueue(encoder.encode("first"));
              },
              cancel(cancelReason) {
                seenReason = cancelReason;
                if (cancelReason === reason) revalidateTag("late");
              },
            },
            { highWaterMark: 0 },
          ),
        ),
    );
    const response = closeAfterResponseWithBody(raw, harness.ctx);
    const outcome = await capture(response.body!.cancel(reason));
    expect(outcome.ok).toBe(true);
    expect(seenReason).toBe(reason);
    await waitForCondition(() => recorded.dataCalls.includes("late"));
    expect(await inner.get("entry")).toBeNull();
  });

  it("rejects a synchronous source cancel error with no refresh queued", async () => {
    const harness = makeHarness();
    const recorded = makeRecorded();
    const controls = new Map<string, TagControl>();
    installCache(recorded, controls);
    const raw = await executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              start(controller) {
                controller.enqueue(encoder.encode("first"));
              },
              cancel() {
                throw new Error("sync cancel failed");
              },
            },
            { highWaterMark: 0 },
          ),
        ),
    );
    const response = closeAfterResponseWithBody(raw, harness.ctx);
    const reader = response.body!.getReader();
    await reader.read();
    const outcome = await capture(reader.cancel("left"));
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(String(outcome.error)).toContain("sync cancel failed");
  });

  it("lets an async cancel refresh finish after close without losing it", async () => {
    const harness = makeHarness();
    const recorded = makeRecorded();
    const dataGate = deferred();
    const cancelStarted = deferred();
    const permit = deferred();
    const controls = new Map([["late", { gate: dataGate.promise }]]);
    const inner = installCache(recorded, controls, {
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");

    const raw = await executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              start(controller) {
                controller.enqueue(encoder.encode("first"));
              },
              async cancel() {
                cancelStarted.resolve();
                await permit.promise;
                revalidateTag("late");
              },
            },
            { highWaterMark: 0 },
          ),
        ),
    );
    const response = closeAfterResponseWithBody(raw, harness.ctx);
    const reader = response.body!.getReader();
    await reader.read();
    const cancelled = capture(reader.cancel("async future work"));
    await cancelStarted.promise;
    permit.resolve();
    dataGate.resolve();
    const outcome = await cancelled;
    expect(outcome.ok).toBe(true);
    await waitForCondition(() => recorded.events.includes("data-end:late"));
    expect(await inner.get("entry")).toBeNull();
  });

  it("cancels after the drain started without cancelling a released reader", async () => {
    const harness = makeHarness();
    const recorded = makeRecorded();
    const dataGate = deferred();
    const producerContinue = deferred();
    const afterDone = deferred();
    const controls = new Map([["late", { gate: dataGate.promise }]]);
    const inner = installCache(recorded, controls, {
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");

    const raw = await executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              async start(controller) {
                controller.enqueue(encoder.encode("first"));
                await producerContinue.promise;
                revalidateTag("late");
                after(async () => {
                  recorded.afterRan += 1;
                  recorded.afterEntry = await inner.get("entry");
                  afterDone.resolve();
                });
                controller.enqueue(encoder.encode("second"));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
        ),
    );
    const response = closeAfterResponseWithBody(raw, harness.ctx);
    const reader = response.body!.getReader();
    await reader.read();
    producerContinue.resolve();
    await waitForCondition(() => recorded.dataCalls.includes("late"));
    await reader.read(); // second
    const doneRead = capture(reader.read());
    await waitForCondition(() => harness.ctx.pendingRevalidations.size === 0);
    const cancelled = capture(reader.cancel("after-drain-start"));
    await turns(2);
    expect(recorded.afterRan).toBe(0);
    dataGate.resolve();

    const [done, cancelOutcome] = await Promise.all([doneRead, cancelled]);
    expect(done.ok).toBe(true);
    expect(cancelOutcome.ok).toBe(true);
    await afterDone.promise;
    expect(recorded.afterRan).toBe(1);
    expect(recorded.afterEntry).toBeNull();
  });

  it("drains a late tag when a cacheable stream falls back on capture timeout", async () => {
    const harness = makeHarness();
    const recorded = makeRecorded();
    const dataGate = deferred();
    const cancelStarted = deferred();
    const afterDone = deferred();
    const never = deferred();
    const controls = new Map([["late", { gate: dataGate.promise }]]);
    const inner = installCache(recorded, controls, {
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");

    const raw = await executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              start(controller) {
                controller.enqueue(encoder.encode("first"));
              },
              async pull() {
                await never.promise;
              },
              async cancel() {
                cancelStarted.resolve();
                revalidateTag("late");
                after(async () => {
                  recorded.afterRan += 1;
                  recorded.afterEntry = await inner.get("entry");
                  afterDone.resolve();
                });
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      { handler: { dynamic: "auto", revalidate: 60 }, revalidateSeconds: 60 },
    );

    const response = closeAfterResponseWithBody(raw, harness.ctx);
    const reader = response.body!.getReader();
    await reader.read();
    const cancelled = capture(reader.cancel("timeout fallback cancel"));
    await cancelStarted.promise;
    await waitForCondition(() => recorded.dataCalls.includes("late"));
    expect(recorded.afterRan).toBe(0);
    dataGate.resolve();
    const outcome = await cancelled;
    expect(outcome.ok).toBe(true);
    await closeAfterResponse(harness.ctx);
    await afterDone.promise;
    expect(recorded.afterRan).toBe(1);
    expect(recorded.afterEntry).toBeNull();
    expect(await inner.get("entry")).toBeNull();
  }, 30_000);

  it.each([undefined, null, 0, false, ""])(
    "forwards a falsy synchronous cancel rejection (%p, no refresh)",
    async (value) => {
      const harness = makeHarness();
      const recorded = makeRecorded();
      const controls = new Map<string, TagControl>();
      installCache(recorded, controls);
      const raw = await executeOnly(
        harness,
        () =>
          new Response(
            new ReadableStream<Uint8Array>(
              {
                start(controller) {
                  controller.enqueue(encoder.encode("first"));
                },
                cancel() {
                  throw value;
                },
              },
              { highWaterMark: 0 },
            ),
          ),
      );
      const response = closeAfterResponseWithBody(raw, harness.ctx);
      const reader = response.body!.getReader();
      await reader.read();
      const outcome = await capture(reader.cancel("disconnect"));
      expect(outcome).toEqual({ ok: false, error: value });
    },
  );

  it.each([undefined, null, 0, false, ""])(
    "forwards a falsy synchronous cancel rejection (%p, with refresh)",
    async (value) => {
      const harness = makeHarness();
      const recorded = makeRecorded();
      const controls = new Map<string, TagControl>();
      const inner = installCache(recorded, controls, {
        expectedContext: harness.ctx.executionContext,
      });
      await seedTaggedEntry(inner, "entry", "late");
      const raw = await executeOnly(
        harness,
        () =>
          new Response(
            new ReadableStream<Uint8Array>(
              {
                start(controller) {
                  controller.enqueue(encoder.encode("first"));
                },
                cancel() {
                  revalidateTag("late");
                  throw value;
                },
              },
              { highWaterMark: 0 },
            ),
          ),
      );
      const response = closeAfterResponseWithBody(raw, harness.ctx);
      const reader = response.body!.getReader();
      await reader.read();
      const outcome = await capture(reader.cancel("disconnect"));
      expect(outcome).toEqual({ ok: false, error: value });
      expect(await inner.get("entry")).toBeNull();
    },
  );

  it.each([
    { isHead: false, mode: "direct" },
    { isHead: true, mode: "direct" },
    { isHead: false, mode: "plainRace" },
    { isHead: true, mode: "plainRace" },
    { isHead: false, mode: "eventRace" },
    { isHead: true, mode: "eventRace" },
  ])(
    "drains work a synchronous cancel wakes in the producer (HEAD=$isHead, mode=$mode)",
    async ({ isHead, mode }) => {
      const harness = makeHarness();
      const recorded = makeRecorded();
      const dataGate = deferred();
      const cdnGate = deferred();
      const controls = new Map([["late", { gate: dataGate.promise }]]);
      const inner = installCache(recorded, controls, {
        cdnGate: cdnGate.promise,
        expectedContext: harness.ctx.executionContext,
      });
      await seedTaggedEntry(inner, "entry", "late");
      expect(await readEntryAfterResponse()).toEqual({ hasEntry: true });
      let handed = false;
      let readOld = false;
      let afterRan = false;
      let beforeClose = false;
      const controller = new AbortController();

      const pending = executeOnly(
        harness,
        () => {
          after(async () => {
            afterRan = true;
            readOld = (await inner.get("entry")) !== null;
          });
          const stopped = new Promise<void>((resolve) => {
            controller.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          const moreData = deferred();
          const stopOrData =
            mode === "direct"
              ? stopped.then(() => ({ kind: "stop" as const }))
              : mode === "plainRace"
                ? Promise.race([stopped, moreData.promise])
                : Promise.race([
                    stopped.then(() => ({ kind: "stop" as const })),
                    moreData.promise.then(() => ({ kind: "data" as const })),
                  ]);
          void stopOrData.then((event) => {
            if (mode === "eventRace" && (event as { kind?: string }).kind !== "stop") return;
            revalidateTag("late");
            beforeClose = !harness.ctx.afterContext.responseClosed;
          });
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode("first"));
              },
              cancel() {
                controller.abort();
              },
            }),
          );
        },
        isHead ? { isAutoHead: true, method: "HEAD" } : {},
      );

      let done: Promise<void>;
      if (isHead) {
        done = pending.then(async (response) => {
          expect(response.body).toBeNull();
          handed = true;
          await closeAfterResponse(harness.ctx);
        });
      } else {
        const response = closeAfterResponseWithBody(await pending, harness.ctx);
        const reader = response.body!.getReader();
        await reader.read();
        done = capture(reader.cancel("client")).then(() => {
          handed = true;
        });
      }

      await turns(10);
      expect(beforeClose).toBe(true);
      expect({ handed, afterRan }).toEqual({ handed: false, afterRan: false });
      const oldOnReturn = handed ? (await readEntryAfterResponse()).hasEntry : false;
      expect(oldOnReturn).toBe(false);

      dataGate.resolve();
      await turns(10);
      expect({ handed, afterRan }).toEqual({ handed: false, afterRan: false });
      cdnGate.resolve();
      await done;
      await turns(10);
      expect(readOld).toBe(false);
      expect(afterRan).toBe(true);
      expect(await readEntryAfterResponse()).toEqual({ hasEntry: false });
    },
  );

  it.each([
    [false, 64],
    [true, 64],
    [false, 1024],
    [true, 1024],
  ])(
    "drains a deep Promise chain after abort before close (HEAD=%s, depth=%i)",
    async (isHead, depth) => {
      const harness = makeHarness();
      const recorded = makeRecorded();
      const dataGate = deferred();
      const cdnGate = deferred();
      const controls = new Map([["late", { gate: dataGate.promise }]]);
      const inner = installCache(recorded, controls, {
        cdnGate: cdnGate.promise,
        expectedContext: harness.ctx.executionContext,
      });
      await seedTaggedEntry(inner, "entry", "late");
      expect(await readEntryAfterResponse()).toEqual({ hasEntry: true });
      const controller = new AbortController();
      let handed = false;
      let afterRan = false;

      const pending = executeOnly(
        harness,
        () => {
          after(async () => {
            afterRan = true;
          });
          const stopped = new Promise<void>((resolve) => {
            controller.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          let chained = stopped.then(() => undefined);
          for (let i = 0; i < depth; i++) chained = chained.then(() => undefined);
          void chained.then(() => {
            revalidateTag("late");
          });
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode("first"));
              },
              cancel() {
                controller.abort();
              },
            }),
          );
        },
        isHead ? { isAutoHead: true, method: "HEAD" } : {},
      );
      let done: Promise<void>;
      if (isHead) {
        done = pending.then(async (response) => {
          expect(response.body).toBeNull();
          handed = true;
          await closeAfterResponse(harness.ctx);
        });
      } else {
        const response = closeAfterResponseWithBody(await pending, harness.ctx);
        const reader = response.body!.getReader();
        await reader.read();
        done = capture(reader.cancel("client")).then(() => {
          handed = true;
        });
      }
      await turns(4);
      expect({ handed, afterRan }).toEqual({ handed: false, afterRan: false });
      dataGate.resolve();
      await turns(4);
      expect({ handed, afterRan }).toEqual({ handed: false, afterRan: false });
      cdnGate.resolve();
      await done;
      await turns(4);
      expect(afterRan).toBe(true);
      expect(await readEntryAfterResponse()).toEqual({ hasEntry: false });
    },
  );

  it("logs one rejection for an explicit HEAD source cancel failure", async () => {
    const harness = makeHarness();
    const error = new Error("expected HEAD cancel failure");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let cancelCount = 0;
    try {
      const response = await executeOnly(
        harness,
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              cancel() {
                cancelCount += 1;
                throw error;
              },
            }),
          ),
        { method: "HEAD", request: new Request("https://example.com", { method: "HEAD" }) },
      );
      await closeAfterResponse(harness.ctx);
      await turns(4);
      expect(response.body).toBeNull();
      expect(cancelCount).toBe(1);
      expect(errorSpy.mock.calls.filter((call) => call.includes(error))).toHaveLength(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("waits for an explicit HEAD source cancel before returning", async () => {
    const harness = makeHarness();
    const recorded = makeRecorded();
    const dataGate = deferred();
    const cdnGate = deferred();
    const seenReason = deferred();
    const controls = new Map([["late", { gate: dataGate.promise }]]);
    const inner = installCache(recorded, controls, {
      cdnGate: cdnGate.promise,
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");
    let seen: unknown = "never";
    let delivered = false;
    const head = executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              start(controller) {
                controller.enqueue(encoder.encode("never-sent"));
              },
              cancel(cancelReason) {
                seen = cancelReason;
                seenReason.resolve();
                revalidateTag("late");
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      { method: "HEAD" },
    ).then((response) => {
      delivered = true;
      return response;
    });
    const firstEvent = await Promise.race([
      seenReason.promise.then(() => "seen" as const),
      head.then(() => "delivered" as const),
    ]);
    expect(firstEvent).toBe("seen");
    expect(seen).toBeUndefined();
    await waitForCondition(() => recorded.dataCalls.includes("late"));
    await turns(3);
    expect(delivered).toBe(false);
    dataGate.resolve();
    await waitForCondition(() => recorded.events.includes("cdn-start:late"));
    await turns(3);
    expect(delivered).toBe(false);
    cdnGate.resolve();
    const response = await head;
    expect(response.body).toBeNull();
    expect(await readEntryAfterResponse()).toEqual({ hasEntry: false });
  });

  it("keeps the automatic HEAD source cancel reason undefined", async () => {
    const harness = makeHarness();
    const recorded = makeRecorded();
    const dataGate = deferred();
    const cdnGate = deferred();
    const seenReason = deferred();
    const controls = new Map([["late", { gate: dataGate.promise }]]);
    const inner = installCache(recorded, controls, {
      cdnGate: cdnGate.promise,
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");
    expect(await inner.get("entry")).not.toBeNull();
    let seen: unknown = "never";
    let delivered = false;
    const head = executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              start(controller) {
                controller.enqueue(encoder.encode("never-sent"));
              },
              cancel(cancelReason) {
                seen = cancelReason;
                seenReason.resolve();
                if (cancelReason == null) revalidateTag("late");
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      { isAutoHead: true, method: "HEAD" },
    ).then((response) => {
      delivered = true;
      return response;
    });
    const firstEvent = await Promise.race([
      seenReason.promise.then(() => "seen" as const),
      head.then(() => "delivered" as const),
    ]);
    expect(firstEvent).toBe("seen");
    expect(seen).toBeUndefined();
    await waitForCondition(() => recorded.dataCalls.includes("late"));
    await turns(4);
    expect(delivered).toBe(false);
    dataGate.resolve();
    await waitForCondition(() => recorded.events.includes("cdn-start:late"));
    await turns(4);
    expect(delivered).toBe(false);
    cdnGate.resolve();
    const response = await head;
    expect(response.body).toBeNull();
    expect(await readEntryAfterResponse()).toEqual({ hasEntry: false });
  });

  it.each([
    { value: new Error("clone cancel failed"), refresh: false },
    { value: undefined, refresh: false },
    { value: 0, refresh: false },
    { value: new Error("clone cancel failed"), refresh: true },
    { value: undefined, refresh: true },
    { value: 0, refresh: true },
  ])(
    "propagates a source cancel error through a preview clone (%p)",
    async ({ value, refresh }) => {
      const harness = makeHarness();
      const recorded = makeRecorded();
      const controls = new Map<string, TagControl>();
      const inner = installCache(recorded, controls, {
        expectedContext: harness.ctx.executionContext,
      });
      await seedTaggedEntry(inner, "entry", "late");
      let copy!: Response;
      const raw = await executeOnly(harness, () => {
        const response = new Response(
          new ReadableStream<Uint8Array>(
            {
              start(controller) {
                controller.enqueue(encoder.encode("first"));
              },
              cancel() {
                if (refresh) revalidateTag("late");
                throw value;
              },
            },
            { highWaterMark: 0 },
          ),
        );
        copy = response.clone();
        return response;
      });
      const copyReader = copy.body!.getReader();
      await copyReader.read();
      const copyCancel = capture(copyReader.cancel("preview"));
      const reader = closeAfterResponseWithBody(raw, harness.ctx).body!.getReader();
      await reader.read();
      const mainCancel = capture(reader.cancel("main"));
      const [copyOutcome, mainOutcome] = await Promise.all([copyCancel, mainCancel]);
      expect(copyOutcome.ok).toBe(false);
      expect(mainOutcome.ok).toBe(false);
      if (!copyOutcome.ok) expect(copyOutcome.error).toBe(value);
      if (!mainOutcome.ok) expect(mainOutcome.error).toBe(value);
      if (refresh) expect(await inner.get("entry")).toBeNull();
    },
  );

  it("delivers auto HEAD only after both queued cache layers settle", async () => {
    const harness = makeHarness();
    const recorded = makeRecorded();
    const dataGate = deferred();
    const cdnGate = deferred();
    const cancelStarted = deferred();
    const controls = new Map([["late", { gate: dataGate.promise }]]);
    const inner = installCache(recorded, controls, {
      cdnGate: cdnGate.promise,
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");

    let delivered = false;
    const head = executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              start(controller) {
                controller.enqueue(encoder.encode("never-sent"));
              },
              cancel() {
                cancelStarted.resolve();
                revalidateTag("late");
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      { isAutoHead: true, method: "HEAD" },
    ).then((response) => {
      delivered = true;
      return response;
    });
    await cancelStarted.promise;
    await waitForCondition(() => recorded.dataCalls.includes("late"));
    await turns(4);
    expect(delivered).toBe(false);
    dataGate.resolve();
    await waitForCondition(() => recorded.events.includes("cdn-start:late"));
    await turns(4);
    expect(delivered).toBe(false);
    cdnGate.resolve();
    const response = await head;
    expect(response.body).toBeNull();
    expect(response.status).toBe(200);
    // A second real request through the execution entry, not a direct cache get.
    expect(await readEntryAfterResponse()).toEqual({ hasEntry: false });
    expect(recorded.cdnCalls).toEqual([["late"]]);
  });

  it("keeps async cancel error results independent of cache speed", async () => {
    const results: Array<{ ok: boolean; error: unknown }> = [];
    for (const slowCache of [false, true]) {
      const harness = makeHarness();
      const recorded = makeRecorded();
      const dataGate = deferred();
      const errorGate = deferred();
      const controls = new Map([["late", { gate: dataGate.promise }]]);
      installCache(recorded, controls, {
        expectedContext: harness.ctx.executionContext,
      });
      const raw = await executeOnly(
        harness,
        () =>
          new Response(
            new ReadableStream<Uint8Array>(
              {
                start(controller) {
                  controller.enqueue(encoder.encode("first"));
                },
                async cancel() {
                  revalidateTag("late");
                  await errorGate.promise;
                  throw new Error("async cancel failed");
                },
              },
              { highWaterMark: 0 },
            ),
          ),
      );
      const reader = closeAfterResponseWithBody(raw, harness.ctx).body!.getReader();
      await reader.read();
      const outcome = capture(reader.cancel("left"));
      if (slowCache) {
        errorGate.resolve();
        await turns(8);
        dataGate.resolve();
      } else {
        dataGate.resolve();
        await turns(8);
        errorGate.resolve();
      }
      const settled = await outcome;
      results.push({ ok: settled.ok, error: settled.ok ? undefined : settled.error });
      await turns(6);
    }
    expect(results[0].ok).toBe(false);
    expect(results[1].ok).toBe(false);
    expect(String(results[0].error)).toContain("async cancel failed");
    expect(String(results[1].error)).toContain("async cancel failed");
  });

  it("drains a late tag when a cacheable stream falls back at the capture limit", async () => {
    const harness = makeHarness();
    const recorded = makeRecorded();
    const dataGate = deferred();
    const afterDone = deferred();
    const controls = new Map([["late", { gate: dataGate.promise }]]);
    const inner = installCache(recorded, controls, {
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");
    const chunk = new Uint8Array(1024 * 1024).fill(65);
    let produced = 0;

    const raw = await executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                controller.enqueue(chunk);
                produced += 1;
                if (produced === 17) {
                  revalidateTag("late");
                  after(async () => {
                    recorded.afterRan += 1;
                    recorded.afterEntry = await inner.get("entry");
                    afterDone.resolve();
                  });
                }
                if (produced === 18) controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      { handler: { dynamic: "auto", revalidate: 60 }, revalidateSeconds: 60 },
    );
    const response = closeAfterResponseWithBody(raw, harness.ctx);
    const reader = response.body!.getReader();
    await reader.read();
    const cancelled = capture(reader.cancel("client stops the download"));
    await waitForCondition(() => recorded.dataCalls.includes("late"));
    expect(recorded.afterRan).toBe(0);
    dataGate.resolve();
    const outcome = await cancelled;
    expect(outcome.ok).toBe(true);
    await closeAfterResponse(harness.ctx);
    await afterDone.promise;
    expect(recorded.afterRan).toBe(1);
    expect(recorded.afterEntry).toBeNull();
    expect(await inner.get("entry")).toBeNull();
  });

  it("allows after() to drain a clone when the client cancels", async () => {
    const harness = makeHarness();
    const recorded = makeRecorded();
    const controls = new Map<string, TagControl>();
    const inner = installCache(recorded, controls, {
      expectedContext: harness.ctx.executionContext,
    });
    void inner;
    let count = 0;
    let ran = false;
    let completed = false;
    let copy!: Response;
    const afterDone = deferred();

    const raw = await executeOnly(harness, () => {
      const response = new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(encoder.encode("x"));
            count += 1;
            if (count === 10) controller.close();
          },
        }),
      );
      copy = response.clone();
      after(async () => {
        ran = true;
        if (!copy.bodyUsed) await copy.text();
        afterDone.resolve();
      });
      return response;
    });
    const reader = closeAfterResponseWithBody(raw, harness.ctx).body!.getReader();
    await reader.read();
    const cancelled = capture(reader.cancel("client gone")).then((result) => {
      completed = true;
      return result;
    });
    const outcome = await cancelled;
    await afterDone.promise;
    await Promise.allSettled(harness.records);
    expect(outcome.ok).toBe(true);
    expect({ ran, completed, count }).toEqual({ ran: true, completed: true, count: 10 });
  });

  it("settles a discarded unconsumed response when the outer close runs", async () => {
    const harness = makeHarness();
    const recorded = makeRecorded();
    const controls = new Map<string, TagControl>();
    installCache(recorded, controls);
    await executeOnly(harness, () => Response.json({ ok: true }));
    // Wait for the close promise itself; do not race a scheduler turn count.
    await closeAfterResponse(harness.ctx);
    expect(recorded.afterRan).toBe(0);
  });

  it("drains a late tag queued by an auto HEAD's discarded source cancel", async () => {
    const harness = makeHarness();
    const recorded = makeRecorded();
    const dataGate = deferred();
    const cancelStarted = deferred();
    const afterDone = deferred();
    const controls = new Map([["late", { gate: dataGate.promise }]]);
    const inner = installCache(recorded, controls, {
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");

    const head = executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              start(controller) {
                controller.enqueue(encoder.encode("never-sent"));
              },
              async cancel() {
                cancelStarted.resolve();
                revalidateTag("late");
                after(async () => {
                  recorded.afterRan += 1;
                  recorded.afterEntry = await inner.get("entry");
                  afterDone.resolve();
                });
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      { isAutoHead: true, method: "HEAD" },
    );
    await cancelStarted.promise;
    await waitForCondition(() => recorded.dataCalls.includes("late"));
    const close = closeAfterResponse(harness.ctx);
    await turns(2);
    expect(recorded.afterRan).toBe(0);
    dataGate.resolve();
    const raw = await head;
    expect(raw.body).toBeNull();
    await close;
    await afterDone.promise;
    expect(recorded.afterEntry).toBeNull();
    expect(await inner.get("entry")).toBeNull();
    expect(recorded.cdnCalls).toEqual([["late"]]);
  });

  it("lets close, refresh and after finish while the source cancel stays pending", async () => {
    const harness = makeHarness();
    const recorded = makeRecorded();
    const dataGate = deferred();
    const cancelStarted = deferred();
    const afterDone = deferred();
    const controls = new Map([["late", { gate: dataGate.promise }]]);
    const inner = installCache(recorded, controls, {
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");
    const raw = await executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              start(controller) {
                controller.enqueue(encoder.encode("first"));
              },
              async cancel() {
                cancelStarted.resolve();
                revalidateTag("late");
                after(async () => {
                  recorded.afterRan += 1;
                  await inner.get("entry");
                  afterDone.resolve();
                });
                await new Promise(() => {});
              },
            },
            { highWaterMark: 0 },
          ),
        ),
    );
    const response = closeAfterResponseWithBody(raw, harness.ctx);
    const reader = response.body!.getReader();
    await reader.read();
    let settled = false;
    const cancelled = capture(reader.cancel("never")).then((result) => {
      settled = true;
      return result;
    });
    void cancelled;
    await cancelStarted.promise;
    await waitForCondition(() => recorded.dataCalls.includes("late"));
    expect(settled).toBe(false);
    dataGate.resolve();
    await closeAfterResponse(harness.ctx);
    await afterDone.promise;
    await turns(4);
    expect(recorded.afterRan).toBe(1);
    expect(await inner.get("entry")).toBeNull();
    expect(settled).toBe(false);
  });

  it("preserves a synchronous source cancel error before closing", async () => {
    const harness = makeHarness();
    const recorded = makeRecorded();
    const dataGate = deferred();
    const cancelStarted = deferred();
    const afterDone = deferred();
    const controls = new Map([["late", { gate: dataGate.promise }]]);
    const inner = installCache(recorded, controls, {
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");

    const raw = await executeOnly(harness, () => {
      after(async () => {
        recorded.afterRan += 1;
        recorded.afterEntry = await inner.get("entry");
        afterDone.resolve();
      });
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            start(controller) {
              controller.enqueue(encoder.encode("first"));
            },
            cancel() {
              cancelStarted.resolve();
              revalidateTag("late");
              throw new Error("sync cancel failed");
            },
          },
          { highWaterMark: 0 },
        ),
      );
    });
    const response = closeAfterResponseWithBody(raw, harness.ctx);
    const reader = response.body!.getReader();
    await reader.read();
    const cancelled = capture(reader.cancel("left"));
    await cancelStarted.promise;
    await waitForCondition(() => recorded.dataCalls.includes("late"));
    dataGate.resolve();

    const outcome = await cancelled;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(String(outcome.error)).toContain("sync cancel failed");
    await afterDone.promise;
    expect(recorded.afterRan).toBe(1);
    expect(recorded.afterEntry).toBeNull();
  });

  it("keeps a non-streamed response's body, status and headers", async () => {
    const recorded = makeRecorded();
    const controls = new Map<string, TagControl>();
    const harness = makeHarness();
    installCache(recorded, controls);

    const raw = await executeOnly(harness, () =>
      Response.json({ ok: true }, { status: 201, headers: { "x-vinext-test": "kept" } }),
    );
    const response = closeAfterResponseWithBody(raw, harness.ctx);
    expect(response.status).toBe(201);
    expect(response.headers.get("x-vinext-test")).toBe("kept");
    expect(await response.json()).toEqual({ ok: true });
    expect(recorded.afterRan).toBe(0);
    expect(harness.records).toHaveLength(0);
  });

  it("closes cleanly when the response is cancelled before any read", async () => {
    const recorded = makeRecorded();
    const controls = new Map<string, TagControl>();
    const afterDone = deferred();
    const harness = makeHarness();
    installCache(recorded, controls);

    const raw = await executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              after(() => {
                recorded.afterRan += 1;
                afterDone.resolve();
              });
              controller.enqueue(encoder.encode("unread"));
            },
          }),
        ),
    );
    const cancelled = await capture(raw.body!.cancel("discard"));
    expect(cancelled.ok).toBe(true);
    // The entry calls close even when the response is discarded.
    await closeAfterResponse(harness.ctx);
    await afterDone.promise;
    expect(recorded.afterRan).toBe(1);
  });

  it.each(["writer", "metrics"])(
    "drains a refresh registered after an async producer returns (%s)",
    async (mode) => {
      const harness = makeHarness();
      const recorded = makeRecorded();
      const dataGate = deferred();
      const cdnGate = deferred();
      const ready = deferred();
      const refresh = deferred();
      const controls = new Map([["late", { gate: dataGate.promise }]]);
      const inner = installCache(recorded, controls, {
        cdnGate: cdnGate.promise,
        expectedContext: harness.ctx.executionContext,
      });
      await seedTaggedEntry(inner, "entry", "late");
      expect(await readEntryAfterResponse()).toEqual({ hasEntry: true });
      let ended = false;
      let readOld = false;
      let afterRan = false;
      let beforeClose = false;

      const raw = await executeOnly(harness, () => {
        after(async () => {
          afterRan = true;
          readOld = (await inner.get("entry")) !== null;
        });
        const invalidate = () => {
          revalidateTag("late");
          beforeClose =
            !harness.ctx.afterContext.responseClosed && harness.ctx.pendingRevalidations.size > 0;
          refresh.resolve();
        };
        if (mode === "metrics") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                async function produce() {
                  controller.enqueue(encoder.encode("chunk"));
                  await ready.promise;
                  controller.close();
                }
                void (async () => {
                  try {
                    await produce().finally(() => {
                      recorded.afterRan += 1;
                    });
                  } finally {
                    invalidate();
                  }
                })();
              },
            }),
          );
        }
        const transform = new TransformStream<Uint8Array, Uint8Array>();
        const writer = transform.writable.getWriter();
        async function writeExport() {
          await writer.write(encoder.encode("chunk"));
          await ready.promise;
          await writer.close();
        }
        void (async () => {
          try {
            await writeExport();
          } finally {
            invalidate();
          }
        })();
        return new Response(transform.readable);
      });

      const reader = closeAfterResponseWithBody(raw, harness.ctx).body!.getReader();
      expect((await reader.read()).done).toBe(false);
      const eof = reader.read().then((result) => {
        ended = result.done;
      });
      ready.resolve();
      await refresh.promise;
      await turns(8);
      expect(beforeClose).toBe(true);
      expect({ ended, afterRan }).toEqual({ ended: false, afterRan: false });
      dataGate.resolve();
      await turns(8);
      expect({ ended, afterRan }).toEqual({ ended: false, afterRan: false });
      cdnGate.resolve();
      await eof;
      await turns(8);
      expect(readOld).toBe(false);
      expect(afterRan).toBe(true);
      expect(await readEntryAfterResponse()).toEqual({ hasEntry: false });
    },
  );

  it.each(["plain", "lock"])(
    "awaits a summary refresh registered after the report purge finishes (%s)",
    async (mode) => {
      const harness = makeHarness();
      const recorded = makeRecorded();
      const first = deferred();
      const reportStarted = deferred();
      const releaseReport = deferred();
      const reportDone = deferred();
      const summaryDataStarted = deferred();
      const summaryDataGate = deferred();
      const summaryCdnStarted = deferred();
      const summaryCdnGate = deferred();
      const inner = installCache(
        recorded,
        new Map([["summary", { gate: summaryDataGate.promise }]]),
      );
      const cache = getDataCacheHandler();
      const prior = cache.revalidateTag.bind(cache);
      cache.revalidateTag = async (tags, durations) => {
        if ([tags].flat().includes("summary")) summaryDataStarted.resolve();
        await prior(tags, durations);
      };
      setCdnCacheAdapter(
        Object.assign(new DefaultCdnCacheAdapter(), {
          async revalidateTag(tags: string | string[]) {
            if ([tags].flat().includes("report")) {
              reportStarted.resolve();
              await releaseReport.promise;
              reportDone.resolve();
            } else {
              summaryCdnStarted.resolve();
              await summaryCdnGate.promise;
            }
          },
        }),
      );
      await seedTaggedEntry(inner, "entry", "summary");
      expect(await readEntryAfterResponse()).toEqual({ hasEntry: true });
      let ended = false;
      let afterRan = false;
      let readOld = false;

      const raw = await executeOnly(harness, () => {
        after(async () => {
          afterRan = true;
          readOld = (await inner.get("entry")) !== null;
        });
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode("chunk"));
              async function finishReport() {
                await first.promise;
                revalidateTag("report");
                controller.close();
                await Promise.all([reportDone.promise, Promise.resolve()]).finally(() => {
                  recorded.events.push("metrics");
                });
              }
              void (async () => {
                try {
                  const work = finishReport();
                  if (mode === "lock") {
                    await work.finally(() => {
                      recorded.events.push("export-lock-released");
                    });
                  } else {
                    await work;
                  }
                } finally {
                  revalidateTag("summary");
                }
              })();
            },
          }),
        );
      });
      const reader = closeAfterResponseWithBody(raw, harness.ctx).body!.getReader();
      await reader.read();
      const eof = reader.read().then((result) => {
        ended = result.done;
      });
      first.resolve();
      await reportStarted.promise;
      await vi.waitFor(() => expect(harness.ctx.pendingRevalidations.size).toBe(0), {
        interval: 2,
      });
      releaseReport.resolve();
      await summaryDataStarted.promise;
      await turns(3);
      expect({ ended, afterRan }).toEqual({ ended: false, afterRan: false });
      summaryDataGate.resolve();
      await summaryCdnStarted.promise;
      await turns(3);
      expect({ ended, afterRan }).toEqual({ ended: false, afterRan: false });
      summaryCdnGate.resolve();
      await eof;
      await turns(3);
      expect(readOld).toBe(false);
      expect(afterRan).toBe(true);
      expect(recorded.events).toContain("metrics");
      expect((await readEntryAfterResponse()).hasEntry).toBe(false);
    },
  );

  it("releases fetch dedupe branches when the source stream ends, before the drain gate", async () => {
    const recorded = makeRecorded();
    const dataGate = deferred();
    const producerContinue = deferred();
    const controls = new Map([["late", { gate: dataGate.promise }]]);
    const harness = makeHarness();
    const inner = installCache(recorded, controls, {
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");
    const cancelSpy = vi.fn();
    const branch = new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelSpy();
        },
      }),
    );
    const dedupe: FetchDedupeEntry = {
      key: "https://example.test/dedupe",
      promise: Promise.resolve(new Response("dedupe")),
      response: branch,
      waiters: 0,
    };
    harness.ctx.afterContext.fetchDedupeMaps = new Set([
      new Map([["https://example.test/dedupe", [dedupe]]]),
    ]);

    const raw = await executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encoder.encode("first"));
              await producerContinue.promise;
              revalidateTag("late");
              controller.enqueue(encoder.encode("second"));
              controller.close();
            },
          }),
        ),
    );
    const response = closeAfterResponseWithBody(raw, harness.ctx);
    const reader = response.body!.getReader();
    await reader.read();
    producerContinue.resolve();
    await waitForCondition(() => recorded.dataCalls.includes("late"));
    await reader.read(); // second
    const done = reader.read();
    await turns(2);

    // The unread fetch branch is released as soon as the source ends, while
    // the invalidation drain is still waiting on its gate.
    expect(harness.ctx.afterContext.fetchDedupeMaps).toBeNull();
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    dataGate.resolve();
    await done;
  });

  it("binds a user stream's pull() to the request context", async () => {
    const recorded = makeRecorded();
    const controls = new Map<string, TagControl>();
    const afterDone = deferred();
    const harness = makeHarness();
    const inner = installCache(recorded, controls, {
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");

    let pulls = 0;
    const raw = await executeOnly(
      harness,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              pulls += 1;
              if (pulls === 1) {
                controller.enqueue(encoder.encode("first"));
                return;
              }
              revalidateTag("late");
              after(async () => {
                recorded.afterRan += 1;
                recorded.afterContextIsRequest =
                  isInsideUnifiedScope() && getRequestContext() === harness.ctx;
                recorded.afterEntry = await inner.get("entry");
                afterDone.resolve();
              });
              controller.enqueue(encoder.encode("second"));
              controller.close();
            },
          }),
        ),
    );
    const response = closeAfterResponseWithBody(raw, harness.ctx);
    const body = await capture(readBody(response));
    expect(body.ok).toBe(true);
    if (body.ok) expect(body.value).toBe("firstsecond");
    await afterDone.promise;
    expect(recorded.afterContextIsRequest).toBe(true);
    expect(recorded.afterEntry).toBeNull();
    expect(harness.records.length).toBe(2);
  });

  it("data failure: CDN purge is skipped, after() still runs once", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const recorded = makeRecorded();
    const dataGate = deferred();
    const producerContinue = deferred();
    const afterDone = deferred();
    const controls = new Map([["bad", { gate: dataGate.promise, fail: true }]]);
    const harness = makeHarness();
    const inner = installCache(recorded, controls, {
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "bad");

    try {
      const raw = await executeOnly(
        harness,
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              async start(controller) {
                controller.enqueue(encoder.encode("first"));
                await producerContinue.promise;
                revalidateTag("bad");
                after(async () => {
                  recorded.afterRan += 1;
                  recorded.afterEntry = await inner.get("entry");
                  afterDone.resolve();
                });
                controller.enqueue(encoder.encode("second"));
                controller.close();
              },
            }),
          ),
      );
      const response = closeAfterResponseWithBody(raw, harness.ctx);
      const reader = response.body!.getReader();
      await reader.read();
      producerContinue.resolve();
      await waitForCondition(() => recorded.dataCalls.includes("bad"));
      await reader.read(); // second
      const done = reader.read();
      dataGate.resolve();
      await done;
      await afterDone.promise;
      expect(recorded.afterRan).toBe(1);
      expect(recorded.afterEntry).not.toBeNull();
      expect(await inner.get("entry")).not.toBeNull();
      expect(recorded.cdnCalls).toEqual([]);
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      for (const gate of gates.splice(0)) gate.resolve();
    }
  });

  it("partial data failure: only the successful tag reaches the CDN adapter", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const recorded = makeRecorded();
    const goodGate = deferred();
    const badGate = deferred();
    const producerContinue = deferred();
    const afterDone = deferred();
    const controls = new Map([
      ["good", { gate: goodGate.promise }],
      ["bad", { gate: badGate.promise, fail: true }],
    ]);
    const harness = makeHarness();
    const inner = installCache(recorded, controls, {
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "goodEntry", "good");
    await seedTaggedEntry(inner, "badEntry", "bad");

    try {
      const raw = await executeOnly(
        harness,
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              async start(controller) {
                controller.enqueue(encoder.encode("first"));
                await producerContinue.promise;
                revalidateTag("good");
                revalidateTag("bad");
                after(async () => {
                  recorded.afterRan += 1;
                  afterDone.resolve();
                });
                controller.enqueue(encoder.encode("second"));
                controller.close();
              },
            }),
          ),
      );
      const response = closeAfterResponseWithBody(raw, harness.ctx);
      const reader = response.body!.getReader();
      await reader.read();
      producerContinue.resolve();
      await waitForCondition(
        () => recorded.dataCalls.includes("good") && recorded.dataCalls.includes("bad"),
      );
      await reader.read(); // second
      const done = reader.read();
      goodGate.resolve();
      badGate.resolve();
      await done;
      await afterDone.promise;
      expect(await inner.get("goodEntry")).toBeNull();
      expect(await inner.get("badEntry")).not.toBeNull();
      expect(recorded.cdnCalls).toEqual([["good"]]);
      expect(recorded.afterRan).toBe(1);
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      for (const gate of gates.splice(0)) gate.resolve();
    }
  });

  it("CDN failure is logged and does not block after()", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const recorded = makeRecorded();
    const afterDone = deferred();
    const controls = new Map<string, TagControl>();
    const harness = makeHarness();
    const inner = installCache(recorded, controls, {
      cdnFail: true,
      expectedContext: harness.ctx.executionContext,
    });
    await seedTaggedEntry(inner, "entry", "late");

    try {
      const raw = await executeOnly(
        harness,
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                revalidateTag("late");
                after(async () => {
                  recorded.afterRan += 1;
                  recorded.afterEntry = await inner.get("entry");
                  afterDone.resolve();
                });
                controller.enqueue(encoder.encode("body"));
                controller.close();
              },
            }),
          ),
      );
      const response = closeAfterResponseWithBody(raw, harness.ctx);
      expect(await readBody(response)).toBe("body");
      await afterDone.promise;
      expect(recorded.afterRan).toBe(1);
      expect(recorded.afterEntry).toBeNull();
      expect(await inner.get("entry")).toBeNull();
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
