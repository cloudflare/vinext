import { describe, expect, it } from "vite-plus/test";
import { getCloudflareContext } from "../packages/cloudflare/src/context.js";
import { withCloudflarePlatform } from "../packages/vinext/src/server/worker-cloudflare-platform.js";
import {
  runWithExecutionContext,
  type ExecutionContextLike,
} from "../packages/vinext/src/shims/request-context.js";

// OpenNext gives each request `getCloudflareContext()` = { env, cf, ctx }
// (@opennextjs/cloudflare, src/api/cloudflare-context.ts, set by
// runWithCloudflareRequestContext in src/cli/templates/worker.ts). vinext's
// Worker entries publish the same context under the same global symbol.

function makeCtx(hostRuntime?: "node" | "worker"): ExecutionContextLike {
  return { waitUntil() {}, passThroughOnException() {}, hostRuntime };
}

const cf = { country: "PT", colo: "LIS" };

function workerRequest(): Request {
  const request = new Request("https://app.example/page");
  Object.defineProperty(request, "cf", { value: cf });
  return request;
}

describe("getCloudflareContext", () => {
  it("returns the Worker's bindings, the request's cf and its ExecutionContext", async () => {
    const env = { DB: { name: "db" } };
    const ctx = makeCtx();

    await withCloudflarePlatform(workerRequest(), env, ctx, () =>
      runWithExecutionContext(ctx, async () => {
        const context = getCloudflareContext();
        expect(context.env).toBe(env);
        expect(context.cf).toBe(cf);
        expect(context.ctx).toBe(ctx);
        expect(await getCloudflareContext({ async: true })).toEqual(context);
      }),
    );
  });

  it("follows a context vinext rewraps inside the request", async () => {
    const env = { KV: {} };
    const outer = makeCtx();
    const inner = makeCtx();

    await withCloudflarePlatform(workerRequest(), env, outer, () =>
      runWithExecutionContext(outer, () =>
        runWithExecutionContext(inner, () => {
          const context = getCloudflareContext();
          expect(context.env).toBe(env);
          expect(context.ctx).toBe(inner);
        }),
      ),
    );
  });

  it("throws outside a Worker request, in both modes", async () => {
    expect(() => getCloudflareContext()).toThrow(/outside a Cloudflare Worker request/);
    await expect(getCloudflareContext({ async: true })).rejects.toThrow(
      /outside a Cloudflare Worker request/,
    );
  });

  it("gives a Node host (Nitro's Node presets) no bindings", () => {
    const ctx = makeCtx("node");
    void withCloudflarePlatform(workerRequest(), { NITRO: true }, ctx, () =>
      runWithExecutionContext(ctx, () => {
        expect(() => getCloudflareContext()).toThrow(/outside a Cloudflare Worker request/);
      }),
    );
  });

  it("reads the request's cf only when the application reads it", async () => {
    // The Workers Cache adapter restores the client's cf behind an accessor
    // and keeps a staged response out of the shared cache once it is read.
    let reads = 0;
    const request = new Request("https://app.example/page");
    Object.defineProperty(request, "cf", {
      get() {
        reads++;
        return cf;
      },
    });
    const env = { DB: {} };
    const ctx = makeCtx("worker");

    await withCloudflarePlatform(request, env, ctx, () =>
      runWithExecutionContext(ctx, () => {
        const context = getCloudflareContext();
        expect(context.env).toBe(env);
        expect(reads).toBe(0);
        expect(context.cf).toBe(cf);
        expect(reads).toBe(1);
      }),
    );
  });

  it("keeps the enclosing request's cf in a nested scope whose request has none", async () => {
    const env = { DB: {} };
    const ctx = makeCtx();

    await withCloudflarePlatform(workerRequest(), env, ctx, () =>
      withCloudflarePlatform(new Request("https://app.example/rebuilt"), env, ctx, () =>
        runWithExecutionContext(ctx, () => {
          expect(getCloudflareContext().cf).toBe(cf);
        }),
      ),
    );
  });

  it("gives a multi-stage handler's context without a host runtime no bindings", () => {
    const ctx = makeCtx();
    void withCloudflarePlatform(
      workerRequest(),
      { NITRO: true },
      ctx,
      () =>
        runWithExecutionContext(ctx, () => {
          expect(() => getCloudflareContext()).toThrow(/outside a Cloudflare Worker request/);
        }),
      "node",
    );
  });
});
