import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { runAppPageProspectiveRender } from "../packages/vinext/src/server/app-page-prospective-render.js";
import { warmPprFallbackShellCaches } from "../packages/vinext/src/server/app-ppr-fallback-shell-render.js";
import { printDebugThrownValueForProspectiveRender } from "../packages/vinext/src/server/prospective-render-errors.js";
import {
  createPprFallbackShellState,
  getPprFallbackShellState,
  runWithPprFallbackShellState,
} from "../packages/vinext/src/shims/ppr-fallback-shell.js";

// The runtime the page dispatcher passes: a fallback shell's state, which a
// prospective render runs under with no fallback params, and its warm-up.
const runtime = {
  getState: getPprFallbackShellState,
  run: <T>(shell: { fallbackParamNames: readonly string[]; routePattern: string }, fn: () => T) =>
    runWithPprFallbackShellState(createPprFallbackShellState(shell), fn),
  warm: warmPprFallbackShellCaches,
};

function closedStream(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.close();
    },
  });
}

describe("runAppPageProspectiveRender", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // Ported from Next.js test/e2e/app-dir/cache-components-errors/prospective-errors.test.ts
  // ("Standard Build ... should not log an error when the prospective render
  // errors with an object in a Page"): app-render.tsx:9395-9408 prints only
  // with NEXT_DEBUG_BUILD.
  it("renders the page once under a shell and ignores what it throws", async () => {
    vi.stubEnv("NEXT_DEBUG_BUILD", "");
    vi.stubEnv("__NEXT_VERBOSE_LOGGING", "");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const shells: Array<ReturnType<typeof getPprFallbackShellState>> = [];
    const renderToReadableStream = vi.fn(
      (_element: unknown, options: { onError: (...args: unknown[]) => unknown }) => {
        shells.push(getPprFallbackShellState());
        options.onError({ boom: "(Object)" }, undefined, undefined);
        return closedStream();
      },
    );

    await runAppPageProspectiveRender({
      buildElement: async () => "page",
      renderToReadableStream,
      routePattern: "/object",
      runtime,
    });

    expect(renderToReadableStream).toHaveBeenCalledTimes(1);
    expect(shells[0]?.fallbackParamNames.size).toBe(0);
    expect(shells[0]?.routePattern).toBe("/object");
    expect(consoleError).not.toHaveBeenCalled();
    expect(getPprFallbackShellState()).toBeNull();
  });

  it("prints what it throws with build debugging", async () => {
    vi.stubEnv("NEXT_DEBUG_BUILD", "true");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    await runAppPageProspectiveRender({
      buildElement: async () => "page",
      renderToReadableStream(_element, options) {
        options.onError({ boom: "(Object)" }, undefined, undefined);
        return closedStream();
      },
      routePattern: "/object",
      runtime,
    });

    expect(consoleError.mock.calls).toEqual([
      [
        "Route /object errored during the prospective render. These errors are normally ignored and may not prevent the route from prerendering but are logged here because build debugging is enabled. The thrown value is logged just following this message",
      ],
      [{ boom: "(Object)" }],
    ]);
  });

  it("ignores a failed stream and a page that failed to build", async () => {
    vi.stubEnv("NEXT_DEBUG_BUILD", "");
    const failing = vi.fn(
      () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error("stream failed"));
          },
        }),
    );
    await expect(
      runAppPageProspectiveRender({
        buildElement: async () => "page",
        renderToReadableStream: failing,
        routePattern: "/error",
        runtime,
      }),
    ).resolves.toBeUndefined();

    const notRendered = vi.fn(closedStream);
    await runAppPageProspectiveRender({
      buildElement: async () => null,
      renderToReadableStream: notRendered,
      routePattern: "/error",
      runtime,
    });
    expect(notRendered).not.toHaveBeenCalled();

    await expect(
      runAppPageProspectiveRender({
        buildElement: async () => {
          throw new Error("build failed");
        },
        renderToReadableStream: notRendered,
        routePattern: "/error",
        runtime,
      }),
    ).resolves.toBeUndefined();
  });
});

describe("printDebugThrownValueForProspectiveRender", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Next.js 16.4.6 server/app-render/prospective-render-utils.ts
  it("prints an Error with its stack, a string, and names the route by its page path", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("BOOM (Error)");
    error.stack = "Error: BOOM (Error)\n    at ErrorFirstTime (app/error/page.tsx:20:11)";

    printDebugThrownValueForProspectiveRender(error, "/blog/:slug");
    printDebugThrownValueForProspectiveRender("BOOM (string)", "/string");

    const printed = consoleError.mock.calls[0]?.[0] as Error;
    expect(printed.message).toBe(
      "Route /blog/[slug] errored during the prospective render. These errors are normally ignored and may not prevent the route from prerendering but are logged here because build debugging is enabled.\n          \nOriginal Error: BOOM (Error)",
    );
    expect(printed.stack).toContain("\n    at ErrorFirstTime (app/error/page.tsx:20:11)");
    expect(consoleError.mock.calls[1]?.[0]).toBe(
      "Route /string errored during the prospective render. These errors are normally ignored and may not prevent the route from prerendering but are logged here because build debugging is enabled. No stack was provided.\n          \nOriginal Message: BOOM (string)",
    );
  });
});
