import { afterEach, expect, test, vi } from "vite-plus/test";

import type {
  ResponseStoreMutationResult,
  WorkersResponseStore,
} from "@cloudflare/workers-response-store";
import {
  captureResponseStoreDataRegeneration,
  captureResponseStoreRscData,
  deferResponseStoreAdmission,
  runWithResponseStoreInvocation,
  trackResponseStoreRegenerationWork,
  WorkersResponseStoreCacheHandler,
  type ResponseStoreInvocationCapture,
} from "../src/cache/response-store-data.runtime";
import { encodeCloudflareCacheTag } from "../src/cache/cdn-adapter.runtime";
import { createRequestContext, runWithRequestContext } from "vinext/shims/unified-request-context";

class TestStore implements WorkersResponseStore {
  response?: Response;
  options?: Parameters<WorkersResponseStore["put"]>[2];
  putResult: ResponseStoreMutationResult = {
    backingStoreUpdated: true,
    edgePurgeAccepted: true,
  };
  mutationResult = this.putResult;
  mutationError?: Error;
  tagExpiration = 0;
  tagExpirationCalls: string[][] = [];

  async fetch(): Promise<Response> {
    return (
      this.response?.clone() ??
      new Response("miss", {
        status: 404,
        headers: { "X-Workers-Response-Store": "MISS" },
      })
    );
  }

  async getTagExpiration(tags: string[]): Promise<number> {
    this.tagExpirationCalls.push(tags);
    return this.tagExpiration;
  }

  async put(
    _request: Request,
    response: Response,
    options?: Parameters<WorkersResponseStore["put"]>[2],
  ): Promise<ResponseStoreMutationResult> {
    if (this.mutationError) throw this.mutationError;
    this.response = response.clone();
    this.response.headers.set("X-Workers-Response-Store", "BLOB-FRESH");
    this.options = options;
    return this.putResult;
  }

  async refresh(): Promise<ResponseStoreMutationResult> {
    if (this.mutationError) throw this.mutationError;
    return this.mutationResult;
  }

  async invalidate(): Promise<ResponseStoreMutationResult> {
    if (this.mutationError) throw this.mutationError;
    return this.mutationResult;
  }

  async purge(): Promise<ResponseStoreMutationResult> {
    if (this.mutationError) throw this.mutationError;
    return this.mutationResult;
  }
}

afterEach(() => vi.restoreAllMocks());

test.each(["throw", 500, 503, 404] as const)(
  "treats a failed data lookup (%s) as a miss and retries after recovery",
  async (failure) => {
    const store = new TestStore();
    const handler = new WorkersResponseStoreCacheHandler(store);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetch = vi.spyOn(store, "fetch");
    if (failure === "throw") fetch.mockRejectedValueOnce(new Error("metadata overloaded"));
    else fetch.mockResolvedValueOnce(new Response("unavailable", { status: failure }));

    await expect(handler.get("key")).resolves.toBeNull();
    expect(errorLog).toHaveBeenCalledOnce();
    await handler.set("key", null);
    await expect(handler.get("key")).resolves.toMatchObject({ value: null });
  },
);

test("treats a failed cached body read as a miss", async () => {
  const store = new TestStore();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(store, "fetch").mockResolvedValue(
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("body unavailable"));
        },
      }),
    ),
  );
  await expect(new WorkersResponseStoreCacheHandler(store).get("key")).resolves.toBeNull();
});

test("dates a use cache entry from when its generation started, like Next.js", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
  try {
    const store = new TestStore();
    const handler = new WorkersResponseStoreCacheHandler(store);
    const cacheControl = { revalidate: 60, expire: 120 };
    await handler.set("generated", null, { cacheControl, timestamp: 1_000_000 - 2_500 });
    expect(store.response?.headers.get("X-Workers-Response-Store-Generated-At")).toBe("997500");
    // The Store ages it from then, including any wait before the write reaches it.
    expect(store.response?.headers.has("Age")).toBe(false);
    expect(store.response?.headers.get("Cache-Control")).toBe(
      "public, max-age=60, stale-while-revalidate=60",
    );
    const entry = await handler.get("generated");
    expect(entry?.lastModified).toBe(997_500);

    // A generation that ran without I/O starts on the write's own frozen clock; the Store's
    // invalidation clock may still have moved past it.
    await handler.set("instant", null, { cacheControl, timestamp: 1_000_000 });
    expect(store.response?.headers.get("X-Workers-Response-Store-Generated-At")).toBe("1000000");

    // Writes without a valid generation start are dated now, as before.
    for (const timestamp of [undefined, Number.NaN, 0, 1_000_001, "997500"]) {
      await handler.set("written", null, { cacheControl, timestamp });
      expect(
        store.response?.headers.get("X-Workers-Response-Store-Generated-At"),
        String(timestamp),
      ).toBeNull();
      await expect(handler.get("written")).resolves.toMatchObject({ lastModified: 1_000_000 });
    }

    // A revalidatePath() during its generation expires it, as Next.js's implicit tags do.
    await handler.set("generated", null, { cacheControl, timestamp: 997_500 });
    store.tagExpiration = 998_000;
    await expect(handler.get("generated", { softTags: ["_N_T_/page"] })).resolves.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("only attaches loopback regeneration to replayable requests", async () => {
  const store = new TestStore();
  const handler = new WorkersResponseStoreCacheHandler(store);

  await runWithResponseStoreInvocation("safe-get", true, () =>
    handler.set("get", null, { cacheControl: { revalidate: 1, expire: 2 } }),
  );
  expect(store.options).toMatchObject({
    coalesce: true,
    purgeExisting: true,
    revalidator: { id: "vinext:data", args: ["get", "safe-get"] },
    // A page replay never runs for a read that finds the entry expired.
    expiryBehavior: "miss",
  });
  expect(store.response?.headers.get("X-Vinext-Response-Store-Replayable")).toBe("1");

  await runWithResponseStoreInvocation("unsafe-post", false, () =>
    handler.set("post", null, { cacheControl: { revalidate: 1, expire: 2 } }),
  );
  // Nothing can regenerate it, so a read past `expire` misses and the caller recomputes it.
  expect(store.options).toEqual({ coalesce: true, expiryBehavior: "miss", purgeExisting: true });
  expect(store.response?.headers.get("X-Vinext-Response-Store-Replayable")).toBeNull();
  // Like a replayable entry, it goes stale at `revalidate`, which also ends its edge copy.
  expect(store.response?.headers.get("Cache-Control")).toBe(
    "public, max-age=1, stale-while-revalidate=1",
  );
});

test("stores the other entries a regeneration recomputes before returning its target", async () => {
  const store = new TestStore();
  const handler = new WorkersResponseStoreCacheHandler(store);
  const stored: string[] = [];
  const put = store.put.bind(store);
  vi.spyOn(store, "put").mockImplementation(async (request, response, options) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    stored.push(options?.revalidator?.args[0] as string);
    return put(request, response, options);
  });
  const cacheControl = { revalidate: 1, expire: 2 };

  const captured = await captureResponseStoreDataRegeneration("target", () =>
    runWithResponseStoreInvocation("page", true, async () => {
      // Cached fetch doesn't await its write.
      void handler.set("sibling", null, { cacheControl });
      await handler.set("target", null, { cacheControl });
    }),
  );

  expect(captured.headers.get("X-Vinext-Response-Store-Replayable")).toBe("1");
  expect(stored).toEqual(["sibling"]);

  // A replay that fails after starting a side write still finishes the write.
  await expect(
    captureResponseStoreDataRegeneration("target", () =>
      runWithResponseStoreInvocation("page", true, async () => {
        void handler.set("failed-sibling", null, { cacheControl });
        throw new Error("render failed");
      }),
    ),
  ).rejects.toThrow("render failed");
  expect(stored).toEqual(["sibling", "failed-sibling"]);
});

test("captures a target that a delegating handler writes after the regeneration returns", async () => {
  const handler = new WorkersResponseStoreCacheHandler(new TestStore());
  const cacheControl = { revalidate: 1, expire: 2 };

  const captured = await captureResponseStoreDataRegeneration("target", () =>
    runWithResponseStoreInvocation("page", true, async () => {
      // A miss in a render hands its write to waitUntil, and a wrapping handler
      // reaches the Store's handler later.
      const write = new Promise((resolve) => setTimeout(resolve, 20)).then(() =>
        handler.set("target", null, { cacheControl }),
      );
      trackResponseStoreRegenerationWork(write);
    }),
  );

  expect(captured.headers.get("X-Vinext-Response-Store-Replayable")).toBe("1");
});

test("skips a regenerated entry the Store could not regenerate itself", async () => {
  const store = new TestStore();
  const handler = new WorkersResponseStoreCacheHandler(store);
  const put = vi.spyOn(store, "put");
  const cacheControl = { revalidate: 1, expire: 2 };

  // A cache function call has no page invocation to fall back to.
  await captureResponseStoreDataRegeneration("target", async () => {
    await handler.set("sibling", null, { cacheControl });
    await handler.set("target", null, { cacheControl });
  });

  expect(put).not.toHaveBeenCalled();
});

test("prefers a cache function invocation over route replay", async () => {
  const store = new TestStore();
  const invocation = {
    encryptedArgs: "encrypted",
    referenceId: "module#cached",
    rootParams: {},
    softTags: ["path-tag"],
  };

  await runWithResponseStoreInvocation("route", true, () =>
    new WorkersResponseStoreCacheHandler(store).set("key", null, {
      cacheControl: { revalidate: 1, expire: 2 },
      cacheFunctionInvocation: invocation,
    }),
  );

  expect(store.options?.revalidator).toEqual({
    id: "vinext:cache-function",
    args: ["key", JSON.stringify(invocation)],
  });
  // Calling the function can't replay the page, so the Store keeps regenerating it on expiry.
  expect(store.options).not.toHaveProperty("expiryBehavior");
});

test("captures App page RSC data for one-request warmup", async () => {
  const capture: ResponseStoreInvocationCapture = { captureRscData: true };
  const rscData = new TextEncoder().encode("flight").buffer;

  runWithResponseStoreInvocation(
    "route",
    true,
    () => captureResponseStoreRscData(Promise.resolve(rscData)),
    capture,
  );

  await expect(capture.rscData?.then((body) => new Response(body).text())).resolves.toBe("flight");
});

test("does not retain App page RSC data for ordinary requests", () => {
  const capture: ResponseStoreInvocationCapture = {};

  runWithResponseStoreInvocation(
    "route",
    true,
    () => captureResponseStoreRscData(Promise.resolve(new ArrayBuffer(0))),
    capture,
  );

  expect(capture.rscData).toBeUndefined();
});

test("paces concurrent admission with each foreground consumer", async () => {
  const pulls = [0, 0];
  const captures: ResponseStoreInvocationCapture[] = [
    { streamResponse: true },
    { streamResponse: true },
  ];
  const foreground = captures.map((capture, index) =>
    runWithResponseStoreInvocation(
      `route-${index}`,
      true,
      () =>
        deferResponseStoreAdmission(
          new Response(
            new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  pulls[index]++;
                  controller.enqueue(new Uint8Array([pulls[index]]));
                  if (pulls[index] === 2) controller.close();
                },
              },
              { highWaterMark: 0 },
            ),
          ),
          async (response) => new Response(await response.arrayBuffer()),
        ),
      capture,
    ),
  );

  await Promise.resolve();
  expect(pulls).toEqual([0, 0]);

  const readers = foreground.map((response) => response?.body?.getReader());
  expect((await readers[0]?.read())?.value).toEqual(new Uint8Array([1]));
  await Promise.resolve();
  expect(pulls).toEqual([1, 0]);

  expect((await readers[1]?.read())?.value).toEqual(new Uint8Array([1]));
  expect((await readers[0]?.read())?.value).toEqual(new Uint8Array([2]));
  expect((await readers[1]?.read())?.value).toEqual(new Uint8Array([2]));
  await Promise.all(readers.map(async (reader) => reader?.read()));
  await Promise.all(captures.map(async (capture) => capture.admittedResponse));
});

test("continues the foreground stream when admission rejects without reading", async () => {
  const capture: ResponseStoreInvocationCapture = { streamResponse: true };
  const chunks = ["first", "second"];
  const foreground = runWithResponseStoreInvocation(
    "route",
    true,
    () =>
      deferResponseStoreAdmission(
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                controller.enqueue(new TextEncoder().encode(chunks.shift()));
                if (chunks.length === 0) controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
        ),
        async () => {
          throw new Error("admission failed");
        },
      ),
    capture,
  );

  await expect(capture.admittedResponse).rejects.toThrow("admission failed");
  await expect(foreground?.text()).resolves.toBe("firstsecond");
});

test.each(["rejects", "is cancelled"] as const)(
  "cancels a blocked source when foreground stops and admission %s",
  async (admissionFailure) => {
    const capture: ResponseStoreInvocationCapture = { streamResponse: true };
    let resolvePullStarted!: () => void;
    const pullStarted = new Promise<void>((resolve) => {
      resolvePullStarted = resolve;
    });
    let rejectAdmission!: (reason: unknown) => void;
    const rejectedAdmission = new Promise<Response>((_resolve, reject) => {
      rejectAdmission = reject;
    });
    let cancelReason: unknown;
    const foreground = runWithResponseStoreInvocation(
      "route",
      true,
      () =>
        deferResponseStoreAdmission(
          new Response(
            new ReadableStream<Uint8Array>(
              {
                pull() {
                  resolvePullStarted();
                  return new Promise(() => {});
                },
                cancel(reason) {
                  cancelReason = reason;
                },
              },
              { highWaterMark: 0 },
            ),
          ),
          (response) =>
            admissionFailure === "rejects" ? rejectedAdmission : Promise.resolve(response),
        ),
      capture,
    );

    await foreground?.body?.cancel("visitor left");
    await pullStarted;
    if (admissionFailure === "rejects") {
      rejectAdmission(new Error("admission failed"));
      await expect(capture.admittedResponse).rejects.toThrow("admission failed");
    } else {
      const admitted = await capture.admittedResponse;
      await admitted?.body?.cancel();
    }
    expect(cancelReason).toBe("visitor left");
  },
);

test("treats a superseded write as a successful no-op", async () => {
  const store = new TestStore();
  store.putResult = { backingStoreUpdated: false, edgePurgeAccepted: false };
  await expect(
    new WorkersResponseStoreCacheHandler(store).set("key", null),
  ).resolves.toBeUndefined();
});

// Matches Next.js's lazy custom-handler expiration lookup:
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache-custom-handler/use-cache-custom-handler.test.ts
test("lazily resolves soft-tag expiration once per request after a candidate hit", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(10_000);
    const store = new TestStore();
    const handler = new WorkersResponseStoreCacheHandler(store);
    await handler.set("key", null);

    await runWithRequestContext(createRequestContext(), async () => {
      await expect(
        Promise.all([
          handler.get("key", { softTags: ["path", "layout"] }),
          handler.get("key", { softTags: ["layout", "path"] }),
        ]),
      ).resolves.not.toContain(null);
    });

    expect(store.tagExpirationCalls).toHaveLength(1);
    expect(store.tagExpirationCalls[0]).toHaveLength(2);

    await runWithRequestContext(createRequestContext(), () =>
      handler.get("key", { softTags: ["path", "layout"] }),
    );
    expect(store.tagExpirationCalls).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

test("does not resolve soft-tag expiration when the data entry misses", async () => {
  const store = new TestStore();
  const handler = new WorkersResponseStoreCacheHandler(store);

  await expect(handler.get("missing", { softTags: ["path"] })).resolves.toBeNull();
  expect(store.tagExpirationCalls).toHaveLength(0);
});

// Like Next.js's IncrementalCache: another fetch of the same URL may have
// stored the entry under different tags.
test("checks a FETCH read's own tags that its entry doesn't carry", async () => {
  const fetchEntry = (tags: string[], tagExpiration: number) => {
    const store = new TestStore();
    store.response = new Response(
      JSON.stringify({
        lastModified: 1000,
        value: {
          kind: "FETCH",
          data: { headers: {}, body: "", status: 200, url: "https://example.com" },
          tags,
        },
      }),
      { headers: { "X-Workers-Response-Store": "BLOB-FRESH" } },
    );
    store.tagExpiration = tagExpiration;
    return { handler: new WorkersResponseStoreCacheHandler(store), store };
  };

  const untracked = fetchEntry(["other"], 2000);
  await expect(
    untracked.handler.get("key", { kind: "FETCH", tags: ["mine", "other"] }),
  ).resolves.toBeNull();
  // The Store already tracks the tags an entry carries.
  expect(untracked.store.tagExpirationCalls).toEqual([[encodeCloudflareCacheTag("mine")]]);

  const tracked = fetchEntry(["mine"], 2000);
  await expect(
    tracked.handler.get("key", { kind: "FETCH", tags: ["mine"] }),
  ).resolves.not.toBeNull();
  // Only a fetch read's own tags count.
  await expect(
    tracked.handler.get("key", { kind: "APP_PAGE", tags: ["other"] }),
  ).resolves.not.toBeNull();
  expect(tracked.store.tagExpirationCalls).toHaveLength(0);

  const older = fetchEntry(["other"], 500);
  await expect(older.handler.get("key", { kind: "FETCH", tags: ["mine"] })).resolves.not.toBeNull();
});

test("treats an eager soft-tag failure as a miss after finishing the response body", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  let releaseBody!: () => void;
  const bodyBlocked = new Promise<void>((resolve) => {
    releaseBody = resolve;
  });
  let markBodyConsumed!: () => void;
  const bodyConsumed = new Promise<void>((resolve) => {
    markBodyConsumed = resolve;
  });
  let rejectExpiration!: (error: Error) => void;
  const expirationBlocked = new Promise<number>((_resolve, reject) => {
    rejectExpiration = reject;
  });
  const store = new TestStore();
  store.response = new Response(
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          await bodyBlocked;
          controller.enqueue(
            new TextEncoder().encode(JSON.stringify({ lastModified: 10_000, value: null })),
          );
          controller.close();
          markBodyConsumed();
        },
      },
      { highWaterMark: 0 },
    ),
    {
      headers: {
        "Content-Type": "application/json",
        "X-Workers-Response-Store": "BLOB-STALE",
      },
    },
  );
  store.getTagExpiration = async (tags) => {
    store.tagExpirationCalls.push(tags);
    return expirationBlocked;
  };

  const result = new WorkersResponseStoreCacheHandler(store).get("key", {
    softTags: ["path"],
  });
  let settled = false;
  void result.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  const missed = expect(result).resolves.toBeNull();
  await vi.waitFor(() => expect(store.tagExpirationCalls).toHaveLength(1));

  rejectExpiration(new Error("expiration unavailable"));
  await Promise.resolve();
  expect(settled).toBe(false);
  releaseBody();
  await bodyConsumed;
  await missed;
  expect(settled).toBe(true);
});

test("retries a suppressed soft-tag failure after purging a corrupt blob", async () => {
  const store = new TestStore();
  const purge = vi.spyOn(store, "purge");
  store.response = new Response("invalid", {
    headers: { "X-Workers-Response-Store": "BLOB-FRESH" },
  });
  let expirationCalls = 0;
  store.getTagExpiration = (tags) => {
    store.tagExpirationCalls.push(tags);
    if (expirationCalls++ === 0) throw new Error("expiration unavailable");
    return Promise.resolve(0);
  };

  const handler = new WorkersResponseStoreCacheHandler(store);
  await runWithRequestContext(createRequestContext(), async () => {
    await expect(handler.get("corrupt", { softTags: ["path"] })).resolves.toBeNull();

    store.response = new Response(JSON.stringify({ lastModified: 10_000, value: null }), {
      headers: { "X-Workers-Response-Store": "BLOB-FRESH" },
    });
    await expect(handler.get("valid", { softTags: ["path"] })).resolves.not.toBeNull();
  });

  expect(store.tagExpirationCalls).toHaveLength(2);
  expect(purge).toHaveBeenCalledOnce();
});

test("does not speculate soft-tag expiration for invalid or non-ok responses", async () => {
  const store = new TestStore();
  const handler = new WorkersResponseStoreCacheHandler(store);

  store.response = new Response("invalid");
  await expect(handler.get("invalid", { softTags: ["path"] })).resolves.toBeNull();

  store.response = new Response("unavailable", {
    status: 503,
    headers: { "X-Workers-Response-Store": "BLOB-FRESH" },
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(handler.get("unavailable", { softTags: ["path"] })).resolves.toBeNull();

  expect(store.tagExpirationCalls).toHaveLength(0);
});

test("rejects a candidate older than the latest soft-tag invalidation", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(10_000);
    const store = new TestStore();
    const handler = new WorkersResponseStoreCacheHandler(store);
    await handler.set("key", null);
    store.tagExpiration = 10_000;

    await expect(handler.get("key", { softTags: ["path"] })).resolves.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("stores data entries without expire as stale indefinitely, like Next.js", async () => {
  const store = new TestStore();
  const handler = new WorkersResponseStoreCacheHandler(store);
  const policy = async (context: Record<string, unknown>) => {
    await runWithResponseStoreInvocation("route", true, () => handler.set("key", null, context));
    return store.response?.headers.get("Cache-Control");
  };

  // unstable_cache and cached fetch pass `revalidate` without `expire`.
  expect(await policy({ revalidate: 1 })).toBe(
    "public, max-age=1, stale-while-revalidate=315360000",
  );
  expect(await policy({ cacheControl: { revalidate: 1, expire: 2 } })).toBe(
    "public, max-age=1, stale-while-revalidate=1",
  );
  expect(await policy({ revalidate: false })).toBe("public, max-age=315360000");
  expect(await policy({ cacheControl: { revalidate: 1.5, expire: 2 } })).toBe(
    "public, max-age=1, stale-while-revalidate=1",
  );
  expect(await policy({ cacheControl: { revalidate: 0.5, expire: 2.2 } })).toBe(
    "public, max-age=1, stale-while-revalidate=2",
  );

  // So does an entry written by a request the Store can't replay, e.g. one with a cookie.
  await runWithResponseStoreInvocation("signed-in", false, () =>
    handler.set("key", null, { revalidate: 60 }),
  );
  expect(store.options).not.toHaveProperty("revalidator");
  expect(store.response?.headers.get("Cache-Control")).toBe(
    "public, max-age=60, stale-while-revalidate=315360000",
  );

  // An indefinite ISR policy uses Infinity, which neither Cache-Control nor JSON can hold.
  await runWithResponseStoreInvocation("signed-in", false, () =>
    handler.set("key", null, { cacheControl: { revalidate: Infinity, expire: Infinity } }),
  );
  expect(store.response?.headers.get("Cache-Control")).toBe("public, max-age=315360000");
  expect(JSON.parse(await store.response!.clone().text()).cacheControl).toEqual({
    revalidate: false,
  });
  expect(await policy({ cacheControl: { revalidate: 60, expire: Infinity } })).toBe(
    "public, max-age=60, stale-while-revalidate=315360000",
  );
  // One that never goes stale still hard-expires at a finite `expire`, e.g. from cacheLife.
  expect(await policy({ cacheControl: { revalidate: Infinity, expire: 600 } })).toBe(
    "public, max-age=600",
  );
  expect(await policy({ cacheControl: { revalidate: false, expire: 2.2 } })).toBe(
    "public, max-age=3",
  );
});

test("leaves a stale replayable hit to the Store's own refresh", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(10_000);
    const store = new TestStore();
    const handler = new WorkersResponseStoreCacheHandler(store);
    await runWithResponseStoreInvocation("route", true, () =>
      handler.set("key", null, { revalidate: 60 }),
    );

    vi.setSystemTime(12_000);
    // A fresh Store hit older than a shorter requested revalidate is still stale for the caller.
    await expect(handler.get("key", { revalidate: 1 })).resolves.toMatchObject({
      cacheState: "stale",
    });
    // A stale Store hit has already scheduled the Store's refresh.
    store.response?.headers.set("X-Workers-Response-Store", "BLOB-STALE");
    await expect(handler.get("key", { revalidate: 1 })).resolves.not.toHaveProperty("cacheState");
  } finally {
    vi.useRealTimers();
  }
});

test("revalidates an invalidated entry the Store cannot regenerate", async () => {
  const store = new TestStore();
  const handler = new WorkersResponseStoreCacheHandler(store);
  await handler.set("key", null);
  await expect(handler.get("key")).resolves.not.toHaveProperty("cacheState");

  store.response?.headers.set("X-Workers-Response-Store", "BLOB-STALE");
  await expect(handler.get("key")).resolves.toMatchObject({ cacheState: "stale" });
});

test("revalidates an entry the Store cannot regenerate once the Store reports it stale", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(10_000);
    const store = new TestStore();
    const handler = new WorkersResponseStoreCacheHandler(store);
    await runWithResponseStoreInvocation("signed-in", false, () =>
      handler.set("key", null, { revalidate: 60 }),
    );

    // A hit the Store still marks fresh just past revalidate (its freshness starts after the
    // write's latency) is fresh: refreshing it now would replace a copy Workers Cache serves.
    vi.setSystemTime(70_500);
    await expect(handler.get("key")).resolves.not.toHaveProperty("cacheState");
    await expect(handler.get("key", { revalidate: 60 })).resolves.not.toHaveProperty("cacheState");
    // A shorter requested revalidate is stale before the Store's own freshness ends.
    await expect(handler.get("key", { revalidate: 30 })).resolves.toMatchObject({
      cacheState: "stale",
    });

    // A copy marked fresh well past revalidate came from a Store that kept it longer.
    vi.setSystemTime(75_001);
    await expect(handler.get("key")).resolves.toMatchObject({ cacheState: "stale" });

    vi.setSystemTime(70_500);
    store.response?.headers.set("X-Workers-Response-Store", "BLOB-STALE");
    await expect(handler.get("key")).resolves.toMatchObject({ cacheState: "stale" });
    await expect(handler.get("key", { revalidate: 60 })).resolves.toMatchObject({
      cacheState: "stale",
    });
  } finally {
    vi.useRealTimers();
  }
});

test("refreshes the revision behind the stale entry a write passes as staleEntry", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(10_000);
    const store = new TestStore();
    const handler = new WorkersResponseStoreCacheHandler(store);
    const readAs = async (
      status: string,
      revision: string | null,
      revalidate?: number,
      softTags?: string[],
    ) => {
      store.response?.headers.set("X-Workers-Response-Store", status);
      if (revision === null) store.response?.headers.delete("X-Workers-Response-Store-Revision");
      else store.response?.headers.set("X-Workers-Response-Store-Revision", revision);
      const entry = await handler.get("key", {
        ...(revalidate === undefined ? {} : { revalidate }),
        ...(softTags ? { softTags } : {}),
      });
      expect(entry).not.toBeNull();
      return entry!;
    };
    const write = async (staleEntry?: unknown) => {
      store.options = undefined;
      await handler.set("key", null, { revalidate: 60, ...(staleEntry ? { staleEntry } : {}) });
      expect(store.options).toBeDefined();
      return store.options;
    };
    await write();

    const stale = await readAs("BLOB-STALE", "7");
    expect(stale).toMatchObject({ cacheState: "stale" });
    // Reads and writes in between, even the request's own invalidation, leave the refresh
    // of that entry a refresh, and every other write an ordinary one.
    const fresh = await readAs("BLOB-FRESH", "8");
    expect(fresh).not.toHaveProperty("cacheState");
    expect(await write()).not.toHaveProperty("replacesRevision");
    expect(await write(fresh)).not.toHaveProperty("replacesRevision");
    await handler.revalidateTag("tag", { expire: 0 });
    expect(await write(stale)).toMatchObject({ replacesRevision: 7 });
    expect(await write(stale)).not.toHaveProperty("replacesTagExpiration");
    expect(await write("7")).not.toHaveProperty("replacesRevision");

    // The Store can't see soft tags expire, so the refresh carries the expiration it read.
    store.tagExpiration = 5_000;
    const softStale = await readAs("BLOB-STALE", "9", undefined, ["_N_T_/b", "_N_T_/a"]);
    expect(await write(softStale)).toMatchObject({
      replacesRevision: 9,
      replacesTagExpiration: { tags: store.tagExpirationCalls.at(-1), expiration: 5_000 },
    });
    store.tagExpiration = 0;

    // A copy stale only to its caller may be an edge copy: replacing it must purge it.
    vi.setSystemTime(40_000);
    const callerStale = await readAs("BLOB-FRESH", "14", 10);
    expect(callerStale).toMatchObject({ cacheState: "stale" });
    expect(await write(callerStale)).not.toHaveProperty("replacesRevision");

    // A stale read without a usable revision leaves its refresh an ordinary write.
    for (const revision of [null, "0", "-1", "1.5", "abc"]) {
      const entry = await readAs("BLOB-STALE", revision);
      expect(entry).toMatchObject({ cacheState: "stale" });
      expect(await write(entry), String(revision)).not.toHaveProperty("replacesRevision");
    }

    // The Store regenerates a replayable entry itself, so its caller's write is no refresh.
    store.response?.headers.set("X-Vinext-Response-Store-Replayable", "1");
    const replayable = await readAs("BLOB-STALE", "16");
    expect(replayable).not.toHaveProperty("cacheState");
    expect(await write(replayable)).not.toHaveProperty("replacesRevision");
  } finally {
    vi.useRealTimers();
  }
});

test("fills the revision its own read missed", async () => {
  const store = new TestStore();
  const handler = new WorkersResponseStoreCacheHandler(store);
  const missAs = (revision: string | null) => {
    vi.spyOn(store, "fetch").mockResolvedValueOnce(
      new Response("miss", {
        status: 404,
        headers: {
          "X-Workers-Response-Store": "MISS",
          ...(revision === null ? {} : { "X-Workers-Response-Store-Revision": revision }),
        },
      }),
    );
  };
  const write = async (cacheRead?: object, key = "key") => {
    store.options = undefined;
    await handler.set(key, null, { revalidate: 60, ...(cacheRead ? { cacheRead } : {}) });
    expect(store.options).toBeDefined();
    return store.options;
  };

  // Concurrent requests that miss a key each fill it: the Store drops all but the first.
  for (const revision of ["0", "4"]) {
    const cacheRead = {};
    missAs(revision);
    await expect(handler.get("key", { cacheRead })).resolves.toBeNull();
    expect(await write(cacheRead)).toMatchObject({ replacesRevision: Number(revision) });
  }

  // Each operation fills only what its own read missed: overlapping reads keep their own
  // revisions, and a write without a read (e.g. once a revalidation skipped it), or whose
  // read found the entry, is an ordinary write.
  const first = {};
  const second = {};
  const hit = {};
  missAs("4");
  missAs("2");
  await expect(handler.get("key", { cacheRead: first })).resolves.toBeNull();
  await expect(handler.get("key", { cacheRead: second })).resolves.toBeNull();
  await expect(handler.get("key", { cacheRead: hit })).resolves.not.toBeNull();
  expect(await write()).not.toHaveProperty("replacesRevision");
  expect(await write(hit)).not.toHaveProperty("replacesRevision");
  expect(await write(second)).toMatchObject({ replacesRevision: 2 });
  expect(await write(first)).toMatchObject({ replacesRevision: 4 });
  // Nor is a write of another key a fill.
  expect(await write(first, "other")).not.toHaveProperty("replacesRevision");

  // A miss without a revision leaves an ordinary write.
  const unrevisioned = {};
  missAs(null);
  await expect(handler.get("key", { cacheRead: unrevisioned })).resolves.toBeNull();
  expect(await write(unrevisioned)).not.toHaveProperty("replacesRevision");

  // Nor is a null that isn't a Store miss one: a soft-tag expiration found the entry, and a
  // regeneration's read of its own key never reaches the Store.
  const softExpired = {};
  store.tagExpiration = Number.MAX_SAFE_INTEGER;
  await expect(
    handler.get("key", { softTags: ["_N_T_/a"], cacheRead: softExpired }),
  ).resolves.toBeNull();
  store.tagExpiration = 0;
  expect(await write(softExpired)).not.toHaveProperty("replacesRevision");
  const regenerating = {};
  const fetch = vi.spyOn(store, "fetch");
  const reads = fetch.mock.calls.length;
  await captureResponseStoreDataRegeneration("key", async () => {
    await expect(handler.get("key", { cacheRead: regenerating })).resolves.toBeNull();
    await handler.set("key", null, { revalidate: 60, cacheRead: regenerating });
  });
  expect(fetch.mock.calls.length).toBe(reads);
  expect(await write(regenerating)).not.toHaveProperty("replacesRevision");
});

test("honors a shorter revalidate requested by a later read", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(10_000);
    const store = new TestStore();
    const handler = new WorkersResponseStoreCacheHandler(store);
    await handler.set("key", null, { cacheControl: { revalidate: 60, expire: 120 } });

    vi.setSystemTime(12_000);
    await expect(handler.get("key", { revalidate: 1 })).resolves.toMatchObject({
      cacheState: "stale",
    });
  } finally {
    vi.useRealTimers();
  }
});

test("invalidates stale tag invalidations and purges expired ones, as Next.js classifies them", async () => {
  const store = new TestStore();
  const invalidate = vi.spyOn(store, "invalidate");
  const purge = vi.spyOn(store, "purge");
  const handler = new WorkersResponseStoreCacheHandler(store);

  await handler.revalidateTag("max-profile", { expire: 31_536_000 });
  await handler.revalidateTag("no-expire", {});
  await handler.revalidateTag("expired");
  await handler.revalidateTag("expire-zero", { expire: 0 });

  expect(invalidate.mock.calls).toEqual([
    [{ tags: [encodeCloudflareCacheTag("max-profile")], expire: 31_536_000 }],
    [{ tags: [encodeCloudflareCacheTag("no-expire")] }],
  ]);
  expect(purge.mock.calls).toEqual([
    [{ tags: [encodeCloudflareCacheTag("expired")] }],
    [{ tags: [encodeCloudflareCacheTag("expire-zero")] }],
  ]);
});

test("propagates mutation errors without treating an unavailable local edge cache as fatal", async () => {
  const store = new TestStore();
  store.putResult = { backingStoreUpdated: true, edgePurgeAccepted: false };
  const handler = new WorkersResponseStoreCacheHandler(store);
  await expect(handler.set("key", null)).resolves.toBeUndefined();

  store.mutationResult = { backingStoreUpdated: false, edgePurgeAccepted: false };
  await expect(handler.revalidateTag("missing", { expire: 60 })).resolves.toBeUndefined();

  store.mutationError = new Error("edge purge failed");
  await expect(handler.set("key", null)).rejects.toThrow("edge purge failed");
  await expect(handler.revalidateTag("posts", { expire: 60 })).rejects.toThrow("edge purge failed");
});
