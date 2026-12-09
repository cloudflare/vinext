/**
 * cloudflare/vinext#2951: Next.js anchors its AsyncLocalStorage instances to
 * global symbols (getOrCreateGlobalAsyncLocalStorage, vercel/next.js#97255),
 * so a module evaluated twice in one realm still shares one storage. The
 * work-unit storage and the hook-warning suppression storage were the last
 * ones vinext created per module evaluation.
 */
import { describe, expect, it, vi } from "vite-plus/test";

async function evaluateTwice<T>(load: () => Promise<T>): Promise<[T, T]> {
  vi.resetModules();
  const first = await load();
  vi.resetModules();
  const second = await load();
  return [first, second];
}

describe("AsyncLocalStorage anchored to global symbols", () => {
  it("shares the work-unit storage across module evaluations", async () => {
    const [first, second] = await evaluateTwice(
      () => import("../packages/vinext/src/shims/internal/work-unit-async-storage.js"),
    );
    expect(first).not.toBe(second);
    expect(second.workUnitAsyncStorage).toBe(first.workUnitAsyncStorage);
    expect(second.requestAsyncStorage).toBe(first.workUnitAsyncStorage);

    const store = { type: "request" } as const;
    first.workUnitAsyncStorage.run(store, () => {
      expect(second.workUnitAsyncStorage.getStore()).toBe(store);
    });
  });

  it("leaves the work-unit store when request scopes are exited", async () => {
    const [{ workUnitAsyncStorage }, { runOutsideRequestScopes }] = await Promise.all([
      import("../packages/vinext/src/shims/internal/work-unit-async-storage.js"),
      import("../packages/vinext/src/shims/internal/als-registry.js"),
    ]);
    workUnitAsyncStorage.run({ type: "request" }, () => {
      expect(runOutsideRequestScopes(() => workUnitAsyncStorage.getStore())).toBeUndefined();
    });
  });

  it("shares the hook-warning suppression storage across module evaluations", async () => {
    const [first, second] = await evaluateTwice(
      () => import("../packages/vinext/src/server/app-hook-warning-suppression.js"),
    );
    expect(second.suppressHookWarningAls).toBe(first.suppressHookWarningAls);
    first.suppressHookWarningAls.run(true, () => {
      expect(second.suppressHookWarningAls.getStore()).toBe(true);
    });
  });
});
