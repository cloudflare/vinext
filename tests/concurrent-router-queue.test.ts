/**
 * `experimental.concurrentRouterQueue`. Ported from Next.js:
 * test/e2e/app-dir/concurrent-router-queue ("fails loudly on link navigation",
 * "fails loudly on server action invocation", "hydrates cleanly without
 * invoking the forked entry points").
 * https://github.com/vercel/next.js/tree/v16.4.6/test/e2e/app-dir/concurrent-router-queue
 *
 * Next.js swaps its navigator and app-call-server modules for stubs at the
 * bundler level (build/create-compiler-aliases.ts:205-221); vinext swaps its
 * router queue seam the same way, in the browser bundle only.
 */
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createConcurrentRouterQueuePlugin,
  toConcurrentRouterQueueId,
} from "../packages/vinext/src/plugins/concurrent-router-queue.js";
import * as sequential from "../packages/vinext/src/shims/internal/app-router-queue.js";
import * as concurrent from "../packages/vinext/src/shims/internal/app-router-queue-concurrent.js";

const NOT_IMPLEMENTED_ERROR =
  "Not implemented: this behavior is not yet supported when " +
  "`experimental.concurrentRouterQueue` is enabled.";

const SHIMS_INTERNAL = path.resolve(
  import.meta.dirname,
  "../packages/vinext/src/shims/internal",
);
const SEQUENTIAL_ID = path.join(SHIMS_INTERNAL, "app-router-queue.ts");
const CONCURRENT_ID = path.join(SHIMS_INTERNAL, "app-router-queue-concurrent.ts");

type ResolveHandler = (
  this: unknown,
  source: string,
  importer: string | undefined,
  options: Record<string, unknown>,
) => Promise<unknown>;

function resolveWith(enabled: boolean, environmentName: string, source: string) {
  const plugin = createConcurrentRouterQueuePlugin(() => enabled);
  const hook = plugin.resolveId as { filter: { id: RegExp }; handler: ResolveHandler };
  expect(hook.filter.id.test(source)).toBe(true);
  const context = {
    environment: { name: environmentName },
    resolve: vi.fn(async () => ({ id: SEQUENTIAL_ID })),
  };
  return hook.handler.call(context, source, path.join(SHIMS_INTERNAL, "../link.tsx"), {});
}

describe("concurrent router queue seam", () => {
  it("lets every operation through on the sequential side", async () => {
    expect(() => sequential.enterNavigatorOperation()).not.toThrow();
    await expect(sequential.callServerThroughRouterQueue(async () => "ran")).resolves.toBe("ran");
  });

  it("throws Next.js's error from every operation on the concurrent side", async () => {
    expect(concurrent.CONCURRENT_ROUTER_QUEUE_NOT_IMPLEMENTED_MESSAGE).toBe(NOT_IMPLEMENTED_ERROR);
    expect(() => concurrent.enterNavigatorOperation()).toThrow(NOT_IMPLEMENTED_ERROR);

    // callServer is async in Next.js: the action caller sees a rejection, and
    // the action never runs.
    const run = vi.fn(async () => "ran");
    await expect(concurrent.callServerThroughRouterQueue(run)).rejects.toThrow(
      NOT_IMPLEMENTED_ERROR,
    );
    expect(run).not.toHaveBeenCalled();
  });

  it("has the same surface on both sides", () => {
    expect(Object.keys(sequential).sort()).toEqual(
      Object.keys(concurrent)
        .filter((key) => key !== "CONCURRENT_ROUTER_QUEUE_NOT_IMPLEMENTED_MESSAGE")
        .sort(),
    );
  });
});

describe("vinext:concurrent-router-queue", () => {
  it("maps the resolved seam to its concurrent side", () => {
    expect(toConcurrentRouterQueueId(SEQUENTIAL_ID)).toBe(CONCURRENT_ID);
    const dist = "/app/node_modules/vinext/dist/shims/internal";
    expect(toConcurrentRouterQueueId(`${dist}/app-router-queue.js`)).toBe(
      `${dist}/app-router-queue-concurrent.js`,
    );
    expect(toConcurrentRouterQueueId("/app/src/app-router-queue.js")).toBeNull();
  });

  it("swaps the seam in the browser bundle when the flag is on", async () => {
    await expect(resolveWith(true, "client", "./internal/app-router-queue.js")).resolves.toEqual({
      id: CONCURRENT_ID,
    });
    await expect(
      resolveWith(true, "client", "../shims/internal/app-router-queue.js"),
    ).resolves.toEqual({ id: CONCURRENT_ID });
  });

  it("leaves the router unchanged when the flag is off, and on the server", async () => {
    await expect(resolveWith(false, "client", "./internal/app-router-queue.js")).resolves.toBeNull();
    await expect(resolveWith(true, "rsc", "./internal/app-router-queue.js")).resolves.toBeNull();
    await expect(resolveWith(true, "ssr", "./internal/app-router-queue.js")).resolves.toBeNull();
  });

  it("does not match the concurrent side itself", () => {
    const plugin = createConcurrentRouterQueuePlugin(() => true);
    const hook = plugin.resolveId as { filter: { id: RegExp } };
    expect(hook.filter.id.test("./app-router-queue-concurrent.js")).toBe(false);
  });
});

describe("App Router entry points with the concurrent router queue", () => {
  afterEach(() => {
    vi.doUnmock("../packages/vinext/src/shims/internal/app-router-queue.js");
    vi.resetModules();
  });

  it("throws from router.push and replace before any navigation bookkeeping", async () => {
    vi.resetModules();
    vi.doMock(
      "../packages/vinext/src/shims/internal/app-router-queue.js",
      () => import("../packages/vinext/src/shims/internal/app-router-queue-concurrent.js"),
    );
    const { appRouterInstance } = await import(
      "../packages/vinext/src/shims/app-router-navigation.js"
    );
    expect(() => appRouterInstance.push("/target-page")).toThrow(NOT_IMPLEMENTED_ERROR);
    expect(() => appRouterInstance.replace("/target-page")).toThrow(NOT_IMPLEMENTED_ERROR);
    // The stub throws before the dangerous-URL check, like Next.js's push.
    expect(() => appRouterInstance.push("javascript:alert(1)")).toThrow(NOT_IMPLEMENTED_ERROR);
  });

  it("keeps the sequential router when the flag is off", async () => {
    vi.resetModules();
    const { appRouterInstance } = await import(
      "../packages/vinext/src/shims/app-router-navigation.js"
    );
    // On the server (no window) push returns without navigating.
    expect(() => appRouterInstance.push("/target-page")).not.toThrow();
  });
});
