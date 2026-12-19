import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type {
  CacheHandler,
  CacheHandlerValue,
} from "../packages/vinext/src/shims/cache-handler.js";

vi.mock("@vitejs/plugin-rsc/react/rsc", () => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  async function materialize(input: unknown): Promise<unknown> {
    // Like React Flight, resolve a thenable before serializing what it holds.
    const value = await input;
    if (Array.isArray(value)) return Promise.all(value.map(materialize));
    if (!value || typeof value !== "object") return value;

    const element = value as {
      type?: string | ((props: Record<string, unknown>) => unknown);
      props?: Record<string, unknown>;
    };
    if (typeof element.type === "function") {
      return materialize(await element.type(element.props ?? {}));
    }
    if (typeof element.type === "string") {
      return {
        type: element.type,
        children: await materialize(element.props?.children),
      };
    }
    return value;
  }

  async function readStream(stream: ReadableStream<Uint8Array>): Promise<string> {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return decoder.decode(bytes);
  }

  return {
    createClientTemporaryReferenceSet: () => ({}),
    createTemporaryReferenceSet: () => ({}),
    decodeReply: async (body: string) => JSON.parse(body),
    encodeReply: async (value: unknown) => JSON.stringify(value),
    renderToReadableStream: (value: unknown) =>
      new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode(JSON.stringify(await materialize(value))));
          controller.close();
        },
      }),
    createFromReadableStream: async (stream: ReadableStream<Uint8Array>) =>
      JSON.parse(await readStream(stream)),
  };
});

describe('"use cache" root-param entry generation', () => {
  beforeEach(async () => {
    const { setCacheHandler, MemoryCacheHandler } =
      await import("../packages/vinext/src/shims/cache.js");
    setCacheHandler(new MemoryCacheHandler());
    const knownRootParams = Reflect.get(
      globalThis,
      Symbol.for("vinext.cacheRuntime.knownRootParamsByFunctionId"),
    ) as Map<string, Set<string>> | undefined;
    knownRootParams?.clear();
  });

  // Ported from Next.js: test/e2e/app-dir/app-root-params-getters/use-cache.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-root-params-getters/use-cache.test.ts
  it("tracks root params read by a returned lazy Server Component", async () => {
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");
    const { getRootParam, runWithRootParamsScope } =
      await import("../packages/vinext/src/shims/root-params.js");

    async function LazyChild() {
      return createElement("span", null, await getRootParam("lang"));
    }

    let calls = 0;
    const cached = registerCachedFunction(async () => {
      calls++;
      return createElement(LazyChild);
    }, "test:lazy-root-param-child");
    const invoke = (lang: string) => runWithRootParamsScope({ lang }, () => cached());

    await invoke("en");
    await invoke("fr");
    expect(calls).toBe(2);

    await expect(invoke("en")).resolves.toEqual({ type: "span", children: "en" });
    await expect(invoke("fr")).resolves.toEqual({ type: "span", children: "fr" });
    expect(calls).toBe(2);
  });

  it("retains the specific entry when the handler can hold only one entry", async () => {
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");
    const { configureUseCacheMemorySize, getUseCacheHandler } =
      await import("../packages/vinext/src/shims/cache.js");
    const { getRootParam, runWithRootParamsScope } =
      await import("../packages/vinext/src/shims/root-params.js");
    // Plain "use cache" keeps its entries in the default kind's memory store,
    // sized by cacheMaxMemorySize. Room for the specific entry, keys included,
    // but not for the redirect too.
    configureUseCacheMemorySize({ cacheMaxMemorySize: 500 });
    try {
      const store = getUseCacheHandler("");
      const set = vi.spyOn(store, "set");

      let calls = 0;
      const cached = registerCachedFunction(async () => {
        calls++;
        return getRootParam("lang");
      }, "test:bounded-root-param-cache");
      const invoke = () => runWithRootParamsScope({ lang: "en" }, () => cached());

      await expect(invoke()).resolves.toBe("en");
      await expect(invoke()).resolves.toBe("en");
      expect(calls).toBe(1);
      // Both entries went to the bounded store.
      expect(set).toHaveBeenCalledTimes(2);
    } finally {
      configureUseCacheMemorySize();
    }
  });

  it("reads root params a generateStaticParams scope lacks inside a nested cache", async () => {
    // Next.js's `cache` work unit takes its root params from the generator's
    // scope and reads them without the generate-static-params check.
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");
    const { getRootParam, runWithGenerateStaticParamsRootParams } =
      await import("../packages/vinext/src/shims/root-params.js");

    const cached = registerCachedFunction(
      async () => String(await getRootParam("lang")),
      "test:generate-static-params-root-param-cache",
    );

    await expect(
      runWithGenerateStaticParamsRootParams("/[lang]", {}, ["lang"], () => cached()),
    ).resolves.toBe("undefined");
    await expect(
      runWithGenerateStaticParamsRootParams("/[lang]", {}, ["lang"], () => getRootParam("lang")),
    ).rejects.toThrow("the `lang` parameter was not provided by a parent `generateStaticParams`");
  });

  it('keys a dev "use cache: private" parent by root params a reused child read', async () => {
    // Like Next.js's `serveJoinedCacheEntry`, a private value reused within the
    // request hands its root params to the private parent that reuses it, so
    // the parent's persisted dev entry is keyed by them.
    vi.stubEnv("NODE_ENV", "development");
    try {
      const { registerCachedFunction } =
        await import("../packages/vinext/src/shims/cache-runtime.js");
      const { getRootParam, runWithRootParamsScope } =
        await import("../packages/vinext/src/shims/root-params.js");
      const { createRequestContext, runWithRequestContext } =
        await import("../packages/vinext/src/shims/unified-request-context.js");

      const child = registerCachedFunction(
        async () => String(await getRootParam("lang")),
        "test:dev-private-root-param-child",
        "private",
      );
      const parent = registerCachedFunction(
        async () => `${await child()}:${Math.random()}`,
        "test:dev-private-root-param-parent",
        "private",
      );
      // Each request reads the child before the parent reuses it. A request
      // serves a stale entry, as a page render does.
      const request = async (lang: string) => {
        const pending: Promise<unknown>[] = [];
        const context = createRequestContext({
          unstableCacheRevalidation: "background",
          executionContext: { waitUntil: (promise) => void pending.push(promise) },
        });
        const value = await runWithRequestContext(context, () =>
          runWithRootParamsScope({ lang }, async () => {
            await child();
            return parent();
          }),
        );
        await Promise.all(pending);
        return value;
      };

      const en = await request("en");
      expect(en).toMatch(/^en:/);
      // The persisted entry is served (stale) to the same root param...
      await expect(request("en")).resolves.toBe(en);
      // ...but not to another one: without the child's root param, the parent's
      // entry would sit at the coarse key and serve "en" here.
      await expect(request("fr")).resolves.toMatch(/^fr:/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("retries a joined dev private fill that read other root params", async () => {
    // Like Next.js's cross-request root param mismatch retry: before the first
    // fill, no root params are known, so both requests share the coarse key.
    // Once the fill shows it read `lang`, the `fr` joiner retries with its key.
    vi.stubEnv("NODE_ENV", "development");
    try {
      const { registerCachedFunction } =
        await import("../packages/vinext/src/shims/cache-runtime.js");
      const { getRootParam, runWithRootParamsScope } =
        await import("../packages/vinext/src/shims/root-params.js");
      const { createRequestContext, runWithRequestContext } =
        await import("../packages/vinext/src/shims/unified-request-context.js");

      let runs = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const cached = registerCachedFunction(
        async () => {
          runs++;
          await gate;
          return String(await getRootParam("lang"));
        },
        "test:dev-private-cross-request-root-params",
        "private",
      );
      const request = (lang: string) =>
        runWithRequestContext(createRequestContext(), () =>
          runWithRootParamsScope({ lang }, () => cached()),
        );

      const en = request("en");
      const fr = request("fr");
      release();
      await expect(Promise.all([en, fr])).resolves.toEqual(["en", "fr"]);
      expect(runs).toBe(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("joins a dev private fill by its root-param key before its write lands", async () => {
    // Once a fill shows it read `lang`, a same-root request computes the
    // specific key. Until the fill's writes land, it must join the fill there,
    // not run the function again.
    vi.stubEnv("NODE_ENV", "development");
    try {
      const { registerCachedFunction } =
        await import("../packages/vinext/src/shims/cache-runtime.js");
      const { getRootParam, runWithRootParamsScope } =
        await import("../packages/vinext/src/shims/root-params.js");
      const { createRequestContext, runWithRequestContext } =
        await import("../packages/vinext/src/shims/unified-request-context.js");
      const { getDevPrivateCacheHandler } =
        await import("../packages/vinext/src/shims/internal/dev-private-cache-handler.js");

      // Hold the fill's first write (the coarse redirect) until released.
      const store = getDevPrivateCacheHandler();
      const set = store.set.bind(store);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let firstWriteStarted!: () => void;
      const writing = new Promise<void>((resolve) => (firstWriteStarted = resolve));
      let writes = 0;
      const spy = vi.spyOn(store, "set").mockImplementation(async (...args) => {
        if (writes++ === 0) {
          firstWriteStarted();
          await gate;
        }
        return set(...args);
      });
      try {
        let runs = 0;
        const cached = registerCachedFunction(
          async () => `${String(await getRootParam("lang"))}:${++runs}`,
          "test:dev-private-cross-request-specific-key",
          "private",
        );
        const request = () =>
          runWithRequestContext(createRequestContext(), () =>
            runWithRootParamsScope({ lang: "en" }, () => cached()),
          );

        const first = request();
        await writing;
        const second = request();
        release();
        await expect(Promise.all([first, second])).resolves.toEqual(["en:1", "en:1"]);
        expect(runs).toBe(1);
      } finally {
        spy.mockRestore();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("finds a background regeneration at the root-param key it discovered until its write lands", async () => {
    // A stale coarse entry starts a regeneration registered under the coarse
    // key. It now reads `lang`, so it writes the coarse redirect, then the
    // specific entry. A same-root request computes the specific key before
    // that write lands: like Next.js, whose handler `get` waits for a pending
    // `set`, it must get the regenerated value, not run the function again.
    vi.stubEnv("NODE_ENV", "development");
    try {
      const { registerCachedFunction } =
        await import("../packages/vinext/src/shims/cache-runtime.js");
      const { getRootParam, runWithRootParamsScope } =
        await import("../packages/vinext/src/shims/root-params.js");
      const { createRequestContext, runWithRequestContext } =
        await import("../packages/vinext/src/shims/unified-request-context.js");
      const { getDevPrivateCacheHandler } =
        await import("../packages/vinext/src/shims/internal/dev-private-cache-handler.js");

      // Hold the regeneration's specific write until released.
      const store = getDevPrivateCacheHandler();
      const set = store.set.bind(store);
      let holdSpecificWrite: Promise<void> | undefined;
      let specificWriteStarted!: () => void;
      const writing = new Promise<void>((resolve) => (specificWriteStarted = resolve));
      const spy = vi.spyOn(store, "set").mockImplementation(async (...args) => {
        if (holdSpecificWrite && args[0].includes(":root-params:")) {
          specificWriteStarted();
          await holdSpecificWrite;
        }
        return set(...args);
      });
      try {
        let runs = 0;
        let readLang = false;
        const cached = registerCachedFunction(
          async () => {
            const run = ++runs;
            return `${readLang ? String(await getRootParam("lang")) : "none"}:${run}`;
          },
          "test:dev-private-regeneration-specific-key",
          "private",
        );
        const pending: Promise<unknown>[] = [];
        const request = () =>
          runWithRequestContext(
            createRequestContext({
              unstableCacheRevalidation: "background",
              executionContext: { waitUntil: (promise) => void pending.push(promise) },
            }),
            () => runWithRootParamsScope({ lang: "en" }, () => cached()),
          );

        await expect(request()).resolves.toBe("none:1");
        await Promise.all(pending);

        readLang = true;
        let release!: () => void;
        holdSpecificWrite = new Promise<void>((resolve) => (release = resolve));
        // Serves the stale coarse entry and regenerates it in the background.
        await expect(request()).resolves.toBe("none:1");
        await writing;

        const third = request();
        release();
        await expect(third).resolves.toBe("en:2");
        await Promise.all(pending);
        expect(runs).toBe(2);
      } finally {
        spy.mockRestore();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("waits for a regeneration of its own root-param key whose redirect write evicted the entry", async () => {
    // A regeneration registered under the specific key writes the coarse
    // redirect first. A bounded handler that can keep one entry evicts the
    // stale specific entry then: a request missing it there must wait for the
    // regeneration's write, not run the function again.
    vi.stubEnv("NODE_ENV", "development");
    try {
      const { registerCachedFunction } =
        await import("../packages/vinext/src/shims/cache-runtime.js");
      const { getRootParam, runWithRootParamsScope } =
        await import("../packages/vinext/src/shims/root-params.js");
      const { createRequestContext, runWithRequestContext } =
        await import("../packages/vinext/src/shims/unified-request-context.js");
      const { getDevPrivateCacheHandler } =
        await import("../packages/vinext/src/shims/internal/dev-private-cache-handler.js");

      // Once armed, the coarse write evicts the specific entry, and the
      // specific write is held until released.
      const store = getDevPrivateCacheHandler();
      const get = store.get.bind(store);
      const set = store.set.bind(store);
      let holdSpecificWrite: Promise<void> | undefined;
      let evicted = false;
      let missedEvicted!: () => void;
      const missed = new Promise<void>((resolve) => (missedEvicted = resolve));
      let specificWriteStarted!: () => void;
      const writing = new Promise<void>((resolve) => (specificWriteStarted = resolve));
      const getSpy = vi.spyOn(store, "get").mockImplementation(async (...args) => {
        if (!evicted || !args[0].includes(":root-params:")) return get(...args);
        missedEvicted();
        return null;
      });
      const setSpy = vi.spyOn(store, "set").mockImplementation(async (...args) => {
        if (holdSpecificWrite) {
          if (!args[0].includes(":root-params:")) {
            evicted = true;
          } else {
            specificWriteStarted();
            await holdSpecificWrite;
            evicted = false;
          }
        }
        return set(...args);
      });
      try {
        let runs = 0;
        const cached = registerCachedFunction(
          async () => `${String(await getRootParam("lang"))}:${++runs}`,
          "test:dev-private-regeneration-own-specific-key",
          "private",
        );
        const pending: Promise<unknown>[] = [];
        const request = () =>
          runWithRequestContext(
            createRequestContext({
              unstableCacheRevalidation: "background",
              executionContext: { waitUntil: (promise) => void pending.push(promise) },
            }),
            () => runWithRootParamsScope({ lang: "en" }, () => cached()),
          );

        await expect(request()).resolves.toBe("en:1");
        await Promise.all(pending);

        let release!: () => void;
        holdSpecificWrite = new Promise<void>((resolve) => (release = resolve));
        // Serves the stale specific entry and regenerates it in the background.
        await expect(request()).resolves.toBe("en:1");
        await writing;

        const third = request();
        await missed;
        release();
        await expect(third).resolves.toBe("en:2");
        await Promise.all(pending);
        expect(runs).toBe(2);
      } finally {
        getSpy.mockRestore();
        setSpy.mockRestore();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("waits for a regeneration write it observed before a read that finished after it", async () => {
    // A read that began while a regeneration was writing its key returns a
    // miss only after that regeneration settled and left the pending writes.
    // The request must still re-read, not run the function again.
    vi.stubEnv("NODE_ENV", "development");
    try {
      const { registerCachedFunction } =
        await import("../packages/vinext/src/shims/cache-runtime.js");
      const { getRootParam, runWithRootParamsScope } =
        await import("../packages/vinext/src/shims/root-params.js");
      const { createRequestContext, runWithRequestContext } =
        await import("../packages/vinext/src/shims/unified-request-context.js");
      const { getDevPrivateCacheHandler } =
        await import("../packages/vinext/src/shims/internal/dev-private-cache-handler.js");

      const store = getDevPrivateCacheHandler();
      const get = store.get.bind(store);
      const set = store.set.bind(store);
      // Hold the regeneration's specific write until released.
      let holdSpecificWrite: Promise<void> | undefined;
      let specificWriteStarted!: () => void;
      const writing = new Promise<void>((resolve) => (specificWriteStarted = resolve));
      const setSpy = vi.spyOn(store, "set").mockImplementation(async (...args) => {
        if (holdSpecificWrite && args[0].includes(":root-params:")) {
          specificWriteStarted();
          await holdSpecificWrite;
        }
        return set(...args);
      });
      // Hold one specific-key read's result (a miss) until released.
      let holdRead: Promise<void> | undefined;
      let readSnapshotted!: () => void;
      const snapshotted = new Promise<void>((resolve) => (readSnapshotted = resolve));
      const getSpy = vi.spyOn(store, "get").mockImplementation(async (...args) => {
        const hold = args[0].includes(":root-params:") ? holdRead : undefined;
        if (hold) holdRead = undefined;
        const result = await get(...args);
        if (hold) {
          readSnapshotted();
          await hold;
        }
        return result;
      });
      try {
        let runs = 0;
        let readLang = false;
        const cached = registerCachedFunction(
          async () => {
            const run = ++runs;
            return `${readLang ? String(await getRootParam("lang")) : "none"}:${run}`;
          },
          "test:dev-private-regeneration-observed-write",
          "private",
        );
        const pending: Promise<unknown>[] = [];
        const request = () =>
          runWithRequestContext(
            createRequestContext({
              unstableCacheRevalidation: "background",
              executionContext: { waitUntil: (promise) => void pending.push(promise) },
            }),
            () => runWithRootParamsScope({ lang: "en" }, () => cached()),
          );

        await expect(request()).resolves.toBe("none:1");
        await Promise.all(pending);

        readLang = true;
        let releaseWrite!: () => void;
        holdSpecificWrite = new Promise<void>((resolve) => (releaseWrite = resolve));
        // Serves the stale coarse entry and regenerates it in the background.
        await expect(request()).resolves.toBe("none:1");
        await writing;
        const regeneration = [...pending];

        let releaseRead!: () => void;
        holdRead = new Promise<void>((resolve) => (releaseRead = resolve));
        const third = request();
        await snapshotted;
        releaseWrite();
        await Promise.all(regeneration);
        releaseRead();
        await expect(third).resolves.toBe("en:2");
        await Promise.all(pending);
        expect(runs).toBe(2);
      } finally {
        getSpy.mockRestore();
        setSpy.mockRestore();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("waits for a regeneration that takes the key after the one a read observed", async () => {
    // A request observes regeneration P writing its key, and its read misses
    // (P's redirect write evicted the entry). P settles, then regeneration Q
    // takes the key and evicts the entry again. The request's re-read misses
    // while Q writes: it must wait for Q, not run the function again.
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");
    const { setCacheHandler } = await import("../packages/vinext/src/shims/cache.js");
    const { getRootParam, runWithRootParamsScope } =
      await import("../packages/vinext/src/shims/root-params.js");
    const { createRequestContext, runWithRequestContext } =
      await import("../packages/vinext/src/shims/unified-request-context.js");

    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => (resolve = done));
      return { promise, resolve };
    };
    let writeGate: ReturnType<typeof deferred> | undefined;
    let writeStarted = deferred();
    let evicted = false;
    let readHold: ReturnType<typeof deferred> | undefined;
    const readHeld = deferred();
    let missed = deferred();
    // Serves every entry stale. Once armed, a redirect write evicts the
    // specific entry, and the specific write waits for the gate it started with.
    const entries = new Map<string, CacheHandlerValue>();
    const handler: CacheHandler = {
      async get(key) {
        if (!key.includes(":root-params:")) return entries.get(key) ?? null;
        const hold = readHold;
        readHold = undefined;
        const entry = evicted ? null : (entries.get(key) ?? null);
        if (hold) {
          readHeld.resolve();
          await hold.promise;
        } else if (!entry) {
          missed.resolve();
        }
        return entry;
      },
      async set(key, data) {
        const gate = writeGate;
        if (gate && !key.includes(":root-params:")) evicted = true;
        if (gate && key.includes(":root-params:")) {
          writeStarted.resolve();
          await gate.promise;
          evicted = false;
        }
        if (data) entries.set(key, { lastModified: Date.now(), value: data, cacheState: "stale" });
      },
      async revalidateTag() {},
    };
    setCacheHandler(handler);

    let runs = 0;
    const cached = registerCachedFunction(
      async () => `${String(await getRootParam("lang"))}:${++runs}`,
      "test:remote-regeneration-replaced-write",
      "remote",
    );
    const pending: Promise<unknown>[] = [];
    const request = () =>
      runWithRequestContext(
        createRequestContext({
          unstableCacheRevalidation: "background",
          executionContext: { waitUntil: (promise) => void pending.push(promise) },
        }),
        () => runWithRootParamsScope({ lang: "en" }, () => cached()),
      );

    await expect(request()).resolves.toBe("en:1");
    await Promise.all(pending);

    // P: regenerates the stale entry; its specific write waits.
    const pGate = (writeGate = deferred());
    await expect(request()).resolves.toBe("en:1");
    await writeStarted.promise;
    const regenerationP = [...pending];

    // The request observes P; its read misses and is held.
    const hold = (readHold = deferred());
    const third = request();
    await readHeld.promise;

    // P settles. Q regenerates P's entry; its redirect write evicts it again.
    writeStarted = deferred();
    const qGate = (writeGate = deferred());
    pGate.resolve();
    await Promise.all(regenerationP);
    await expect(request()).resolves.toBe("en:2");
    await writeStarted.promise;

    missed = deferred();
    hold.resolve();
    await missed.promise;
    qGate.resolve();
    await expect(third).resolves.toBe("en:3");
    await Promise.all(pending);
    expect(runs).toBe(3);
  });
});
