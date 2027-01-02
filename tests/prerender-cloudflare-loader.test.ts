import { expect, it, vi } from "vite-plus/test";
import { register } from "node:module";
import { registerPrerenderCloudflareLoader } from "../packages/vinext/src/build/prerender-cloudflare-loader.js";
import { runWithHeadersContext } from "vinext/shims/headers";
import { isRenderDynamicLatched } from "vinext/shims/internal/headers-state";

vi.mock("node:module", () => ({ register: vi.fn() }));

// The loader registers once per process, and Vitest clears mock calls between
// tests, so capture the registered loader URL before any test runs.
registerPrerenderCloudflareLoader();
const [[loaderUrl]] = vi.mocked(register).mock.calls;

it("rejects binding access and presence checks during prerender", async () => {
  const loader = await import(/* @vite-ignore */ String(loaderUrl));
  const { url } = await loader.resolve("cloudflare:workers", {}, () => {
    throw new Error("native Worker import should be intercepted");
  });
  const { env } = await import(/* @vite-ignore */ url);

  expect(() => env.MY_KV).toThrow("Cloudflare bindings are unavailable");
  expect(() => "MY_KV" in env).toThrow("Cloudflare bindings are unavailable");
  expect(() => Object.keys(env)).toThrow("Cloudflare bindings are unavailable");
  expect(() => Object.hasOwn(env, "MY_KV")).toThrow("Cloudflare bindings are unavailable");
});

it("links Worker base classes but rejects their use during Node prerender", async () => {
  const loader = await import(/* @vite-ignore */ String(loaderUrl));
  const { url } = await loader.resolve("cloudflare:workers", {}, () => {
    throw new Error("native Worker import should be intercepted");
  });
  const named = await import(
    /* @vite-ignore */
    `data:text/javascript,${encodeURIComponent(`
      import { WorkerEntrypoint, DurableObject, RpcTarget, RpcPromise, RpcProperty, ServiceStub, restore, abortIsolate, exports as workerExports } from ${JSON.stringify(url)};
      export { WorkerEntrypoint, DurableObject, RpcTarget, RpcPromise, RpcProperty, ServiceStub, restore, abortIsolate, workerExports };
    `)}`
  );

  expect(() => new named.WorkerEntrypoint()).toThrow("unavailable during build-time prerendering");
  expect(() => new named.DurableObject()).toThrow("unavailable during build-time prerendering");
  expect(() => new named.RpcTarget()).toThrow("unavailable during build-time prerendering");
  expect(() => new named.RpcPromise()).toThrow("unavailable during build-time prerendering");
  expect(() => new named.RpcProperty()).toThrow("unavailable during build-time prerendering");
  expect(() => new named.ServiceStub()).toThrow("unavailable during build-time prerendering");
  expect(() => named.restore()).toThrow("unavailable during build-time prerendering");
  expect(() => named.abortIsolate()).toThrow("unavailable during build-time prerendering");
  expect(() => named.workerExports.CACHE).toThrow("unavailable during build-time prerendering");
});

// A binding read or waitUntil() call leaves a page to runtime, so it counts as
// dynamic use of the render that made it, except under `dynamic = "error"`,
// whose request APIs reject before they mark dynamic usage.
it("marks Worker runtime calls as dynamic use, except in a dynamic = 'error' render", async () => {
  const loader = await import(/* @vite-ignore */ String(loaderUrl));
  const { url } = await loader.resolve("cloudflare:workers", {}, () => {
    throw new Error("native Worker import should be intercepted");
  });
  const { env, waitUntil } = await import(/* @vite-ignore */ url);
  const latchesAfter = (call: () => unknown, accessError?: Error) =>
    runWithHeadersContext({ headers: new Headers(), cookies: new Map(), accessError }, async () => {
      expect(call).toThrow("unavailable during build-time prerendering");
      return isRenderDynamicLatched();
    });

  expect(await latchesAfter(() => env.MY_KV)).toBe(true);
  expect(await latchesAfter(() => waitUntil(Promise.resolve()))).toBe(true);
  const accessError = new Error('Page with `dynamic = "error"` used a dynamic API');
  expect(await latchesAfter(() => env.MY_KV, accessError)).toBe(false);
  expect(await latchesAfter(() => waitUntil(Promise.resolve()), accessError)).toBe(false);
});
