import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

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
    const { setCacheHandler, MemoryCacheHandler } =
      await import("../packages/vinext/src/shims/cache.js");
    const { getRootParam, runWithRootParamsScope } =
      await import("../packages/vinext/src/shims/root-params.js");
    setCacheHandler(new MemoryCacheHandler({ cacheMaxMemorySize: 300 }));

    let calls = 0;
    const cached = registerCachedFunction(async () => {
      calls++;
      return getRootParam("lang");
    }, "test:bounded-root-param-cache");
    const invoke = () => runWithRootParamsScope({ lang: "en" }, () => cached());

    await expect(invoke()).resolves.toBe("en");
    await expect(invoke()).resolves.toBe("en");
    expect(calls).toBe(1);
  });

  // A hit skips the function, so a shell must still vary on the root params
  // its earlier runs read.
  it("records a cached function's root params in a shell's vary params on a hit", async () => {
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");
    const { getRootParam, runWithRootParamsScope } =
      await import("../packages/vinext/src/shims/root-params.js");
    const { createPprFallbackShellState, runWithPprFallbackShellState } =
      await import("../packages/vinext/src/shims/ppr-fallback-shell.js");

    let calls = 0;
    const cached = registerCachedFunction(async () => {
      calls++;
      return getRootParam("lang");
    }, "test:shell-vary-root-param");
    await runWithRootParamsScope({ lang: "en" }, () => cached());

    const varyParams = new Set<string>();
    const state = createPprFallbackShellState({
      fallbackParamNames: [],
      routePattern: "/:lang",
      varyParams,
    });
    await expect(
      runWithPprFallbackShellState(state, () =>
        runWithRootParamsScope({ lang: "en" }, () => cached()),
      ),
    ).resolves.toBe("en");
    expect(calls).toBe(1);
    expect([...varyParams]).toEqual(["lang"]);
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
});
