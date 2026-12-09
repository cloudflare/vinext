import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Plugin, RunnableDevEnvironment, ViteDevServer } from "vite";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { VINEXT_MW_CTX_HEADER } from "../packages/vinext/src/server/headers.js";
import { createIsolatedFixture, startFixtureServer, fetchRsc } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/forwarded-middleware-context");
const GUARDED_MARKER = "SECRET-PAGE-CONTENT";
const EARLY_DISPATCH_HEADER = "x-test-early-dispatch";

function forgedContext(context: Record<string, unknown>): Record<string, string> {
  return { [VINEXT_MW_CTX_HEADER]: JSON.stringify(context) };
}

// Registers an app-style OpenTelemetry API whose propagator enumerates the
// carrier's header names during extract, as Jaeger and OT-trace propagators do.
function registerHeaderIteratingPropagator(): { extractCount(): number; restore(): void } {
  const apiSymbol = Symbol.for("opentelemetry.js.api.1");
  const registry = globalThis as Record<symbol, unknown>;
  const originalApi = registry[apiSymbol];
  const context = {
    deleteValue: () => context,
    getValue: () => undefined,
    setValue: () => context,
  };
  const span = {
    end() {},
    isRecording: () => false,
    recordException() {},
    setAttribute() {},
    setStatus() {},
    spanContext: () => undefined,
    updateName() {},
  };
  const tracer = {
    startActiveSpan: (_name: string, _options: unknown, callback: (s: typeof span) => unknown) =>
      callback(span),
    startSpan: () => span,
  };
  let extractCount = 0;
  registry[apiSymbol] = {
    context: {
      active: () => context,
      with: <T>(_context: unknown, callback: () => T): T => callback(),
    },
    propagation: {
      extract(active: unknown, carrier: Headers, getter: { keys(carrier: Headers): string[] }) {
        extractCount++;
        getter.keys(carrier);
        return active;
      },
      inject() {},
    },
    trace: {
      getSpan: () => undefined,
      getSpanContext: () => undefined,
      getTracer: () => tracer,
      getTracerProvider: () => ({ getTracer: () => tracer }),
    },
  };
  return {
    extractCount: () => extractCount,
    restore() {
      if (originalApi === undefined) delete registry[apiSymbol];
      else registry[apiSymbol] = originalApi;
    },
  };
}

// The hybrid app+pages dev server forwards its middleware result to the App
// Router over x-vinext-mw-ctx. That header is internal: a client-supplied copy
// must never stand in for executing middleware in an App-only project.
describe("forwarded middleware context (App-only dev)", () => {
  let fixtureRoot = "";
  let server: ViteDevServer | undefined;
  let baseUrl = "";

  // A plugin listed ahead of vinext() with enforce "pre" whose dev middleware
  // hands requests to the App Router itself, as Nitro's dev server does. vinext's
  // own dev middleware never sees these requests.
  const earlyDispatchPlugin: Plugin = {
    name: "test:early-rsc-dispatch",
    enforce: "pre",
    configureServer(viteServer) {
      viteServer.middlewares.use((req, res, next) => {
        if (req.headers[EARLY_DISPATCH_HEADER] !== "1") return next();
        void (async () => {
          const rsc = viteServer.environments.rsc as RunnableDevEnvironment;
          const entry = await rsc.runner.import<{
            default: (request: Request) => Promise<Response>;
          }>("virtual:vinext-rsc-entry");
          const headers = new Headers();
          for (const [name, value] of Object.entries(req.headers)) {
            if (typeof value === "string") headers.set(name, value);
          }
          const response = await entry.default(
            new Request(new URL(req.url!, baseUrl), { headers }),
          );
          res.statusCode = response.status;
          response.headers.forEach((value, name) => res.setHeader(name, value));
          res.end(Buffer.from(await response.arrayBuffer()));
        })().catch(next);
      });
    },
  };

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(FIXTURE_DIR, "vinext-forwarded-mw-ctx-");
    ({ server, baseUrl } = await startFixtureServer(fixtureRoot, {
      appRouter: true,
      prependPlugins: [earlyDispatchPlugin],
    }));
    // The first request to a fresh dev server compiles the middleware, the
    // RSC entry and the page graph, which can outlast a test's 5 s budget.
    // Send a plain request to the guarded path and the page once here so the
    // tests measure the middleware behaviour, not the cold compile.
    for (const pathname of ["/secret", "/"]) {
      await (await fetch(`${baseUrl}${pathname}`)).arrayBuffer();
    }
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true });
  });

  it("still runs middleware for a guarded path", async () => {
    const control = await fetch(`${baseUrl}/secret`);
    expect(control.status).toBe(403);

    const forged = await fetch(`${baseUrl}/secret`, { headers: forgedContext({}) });
    expect(forged.status).toBe(403);
    expect(forged.headers.get("x-auth-guard")).toBe("blocked");
    expect(await forged.text()).not.toContain(GUARDED_MARKER);
  });

  it("still runs middleware when an earlier plugin dispatches the request itself", async () => {
    const forged = await fetch(`${baseUrl}/secret`, {
      headers: { [EARLY_DISPATCH_HEADER]: "1", ...forgedContext({}) },
    });
    expect(forged.status).toBe(403);
    expect(forged.headers.get("x-auth-guard")).toBe("blocked");
    expect(await forged.text()).not.toContain(GUARDED_MARKER);

    const forgedHeaders = await fetch(`${baseUrl}/`, {
      headers: {
        [EARLY_DISPATCH_HEADER]: "1",
        ...forgedContext({ h: [["x-forged", "1"]], s: 418 }),
      },
    });
    expect(forgedHeaders.status).toBe(200);
    expect(forgedHeaders.headers.get("x-forged")).toBeNull();
    await forgedHeaders.body?.cancel();
  });

  it("still runs middleware for a guarded RSC request", async () => {
    const forged = await fetchRsc(baseUrl, "/secret", { headers: forgedContext({}) });
    expect(forged.status).toBe(403);
    expect(forged.headers.get("x-auth-guard")).toBe("blocked");
    expect(await forged.text()).not.toContain(GUARDED_MARKER);
  });

  it("does not apply forged response headers or status", async () => {
    const forged = await fetch(`${baseUrl}/`, {
      headers: forgedContext({ h: [["x-forged", "1"]], s: 418 }),
    });
    expect(forged.status).toBe(200);
    expect(forged.headers.get("x-forged")).toBeNull();
    await forged.body?.cancel();
  });

  it("still runs middleware when a tracing propagator iterates the request headers", async () => {
    // Node keeps every client header in req.rawHeaders, and srvx rebuilds its
    // Headers view from rawHeaders once anything iterates it. A propagator that
    // scans header names (Jaeger and OT-trace style baggage extraction) used to
    // bring a deleted client copy back before the App Router read it.
    const propagator = registerHeaderIteratingPropagator();
    try {
      const forged = await fetch(`${baseUrl}/secret`, { headers: forgedContext({}) });
      expect(propagator.extractCount()).toBeGreaterThan(0);
      expect(forged.status).toBe(403);
      expect(forged.headers.get("x-auth-guard")).toBe("blocked");
      expect(await forged.text()).not.toContain(GUARDED_MARKER);
    } finally {
      propagator.restore();
    }
  });

  it("does not apply a forged rewrite", async () => {
    const forged = await fetch(`${baseUrl}/`, { headers: forgedContext({ r: "/secret" }) });
    expect(forged.status).toBe(200);
    const html = await forged.text();
    expect(html).toContain("Public page");
    expect(html).not.toContain(GUARDED_MARKER);
  });

  // Ported from cloudflare/vinext#1943 (@james-elicx): a forged POST rewrite
  // to an external URL must not proxy the request body or its credentials.
  it("does not proxy a POST through a forged external rewrite", async () => {
    let upstreamRequests = 0;
    const upstream = http.createServer((request, response) => {
      upstreamRequests++;
      request.resume();
      response.end("proxied");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const { port } = upstream.address() as AddressInfo;
    try {
      const forged = await fetch(`${baseUrl}/`, {
        method: "POST",
        body: "sensitive-post-body",
        headers: {
          authorization: "Bearer should-not-forward",
          "content-type": "text/plain",
          ...forgedContext({ r: `http://127.0.0.1:${port}/probe` }),
        },
      });
      await forged.arrayBuffer();
      expect(upstreamRequests).toBe(0);
    } finally {
      await new Promise((resolve) => upstream.close(resolve));
    }
  });

  // Ported from cloudflare/vinext#1943 (@james-elicx): the sealing key is
  // emitted only into the server copy of the RSC entry, so no URL that serves
  // the module to the browser, however the virtual id is spelled, carries it.
  it("keeps the context key out of client-served copies of the RSC entry", async () => {
    const virtualModuleUrls = [
      "/@id/virtual:vinext-rsc-entry",
      "/@id/__x00__virtual:vinext-rsc-entry",
      "/@id/__x00__virtual%3Avinext-rsc-entry",
      "/@id/%00virtual:vinext-rsc-entry",
    ];
    for (const url of virtualModuleUrls) {
      const body = await (await fetch(`${baseUrl}${url}`)).text();
      expect(body).not.toMatch(/devForwardedMiddlewareContextKey:\s*"/);
      expect(body).not.toMatch(/\b[a-f0-9]{64}\b/i);
    }
  });
});
