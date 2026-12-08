import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { configureWorkersCacheEntrypoints } from "../packages/cloudflare/src/cache/cdn-adapter-config.js";
import worker, {
  VinextCachedResponse,
  VinextUncachedResponse,
} from "../packages/cloudflare/src/cache/cdn-adapter.worker.js";
import { VINEXT_CDN_BUILD_ID_HEADER } from "../packages/cloudflare/src/cache/cdn-build-id.js";
import {
  createSharedPagesPageCacheIdentity,
  PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
  type WorkerResponseStageProps,
} from "../packages/vinext/src/server/worker-stages.js";
import { VINEXT_RSC_VARY_HEADER } from "../packages/vinext/src/server/headers.js";
import {
  createSharedAppCacheIdentity,
  type SharedAppCacheIdentityProps,
} from "../packages/vinext/src/server/app-worker-stages.js";
import { VINEXT_CACHE_IDENTITY_ORIGIN } from "../packages/vinext/src/server/multi-stage.js";
import { cloneRequestWithUrl } from "../packages/vinext/src/server/request-pipeline.js";
import { NextRequest } from "../packages/vinext/src/shims/server.js";

type PagesPageResponseStageProps = Extract<WorkerResponseStageProps, { kind: "pages-page" }>;

const stages = vi.hoisted(() => ({
  request: vi.fn(),
  response: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  tracing: undefined,
  WorkerEntrypoint: class<Env, Props> {
    protected ctx: { props: Props };
    protected env: Env;

    constructor(ctx: { props: Props }, env: Env) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.mock("virtual:vinext-request-stage", () => ({
  handleRequestStage: stages.request,
}));

vi.mock("virtual:vinext-response-stage", () => ({
  handleResponseStage: stages.response,
}));

function createEntrypoint(props: unknown, env: unknown = { binding: "value" }) {
  return Object.assign(Object.create(VinextCachedResponse.prototype), {
    ctx: { props },
    env,
  }) as VinextCachedResponse;
}

function createUncachedEntrypoint(props: unknown, env: unknown = { binding: "value" }) {
  return Object.assign(Object.create(VinextUncachedResponse.prototype), {
    ctx: { props },
    env,
  }) as VinextUncachedResponse;
}

function responseStageInvocation(
  props: unknown,
  requestUrl = "https://example.com/page",
  requestMethod = "GET",
) {
  return { options: { cache: "shared" }, props, requestMethod, requestUrl };
}

function pagesPageProps(
  resolvedUrl: string,
  renderOptions: PagesPageResponseStageProps["renderOptions"],
): PagesPageResponseStageProps {
  return {
    buildId: "test-build",
    cacheability: {
      policyHeaders: null,
      probeMode: null,
      resolvedRoutePathname: new URL(resolvedUrl, "https://example.com").pathname,
    },
    kind: "pages-page",
    protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
    requestHost: "example.com",
    renderOptions,
    resolvedUrl,
    sharedAcrossHosts: false,
    stagedHeaders: null,
  };
}

type PreFixResponseStageInvocation = {
  options: { cache: "shared" | "bypass" };
  props: unknown;
  requestMethod: string;
  requestUrl: string;
};

/** Snapshot of the response-stage parser immediately before the wire-version fix. */
function getPreFixResponseStageInvocation(value: unknown): PreFixResponseStageInvocation | null {
  if (!value || typeof value !== "object") return null;
  const options = Reflect.get(value, "options");
  if (!options || typeof options !== "object") return null;
  const cache = Reflect.get(options, "cache");
  if (cache !== "shared" && cache !== "bypass") return null;
  const requestUrl = Reflect.get(value, "requestUrl");
  if (typeof requestUrl !== "string") return null;
  const requestMethod = Reflect.get(value, "requestMethod");
  if (typeof requestMethod !== "string" || requestMethod.length === 0) return null;
  try {
    new URL(requestUrl);
  } catch {
    return null;
  }
  return {
    options: options as PreFixResponseStageInvocation["options"],
    props: Reflect.get(value, "props"),
    requestMethod,
    requestUrl,
  };
}

/** Local pre-fix entrypoint used to exercise a real rolling-deploy boundary. */
class PreFixVinextCachedResponse {
  constructor(
    private readonly props: unknown,
    private readonly buildIdentity: string,
  ) {}

  async fetch(request: Request): Promise<Response> {
    const invocation = getPreFixResponseStageInvocation(this.props);
    if (!invocation) {
      return this.stamp(new Response("Invalid vinext response-stage invocation", { status: 400 }));
    }
    const restored = new Request(new Request(invocation.requestUrl, request), {
      method: invocation.requestMethod,
    });
    const response = await stages.response(
      restored,
      {},
      { hostRuntime: "worker" },
      invocation.props,
      async () => new Response(null, { status: 501 }),
      invocation.options,
    );
    return this.stamp(response);
  }

  private stamp(response: Response): Response {
    const headers = new Headers(response.headers);
    headers.set(VINEXT_CDN_BUILD_ID_HEADER, this.buildIdentity);
    return new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  }
}

function isWorkersCacheAdmissible(response: Response): boolean {
  // This deliberately models only the RFC admission decision needed by this
  // regression, not every feature of Workers Cache.
  return (
    response.status === 200 &&
    response.headers.get("Cloudflare-CDN-Cache-Control")?.includes("public") === true
  );
}

describe("Cloudflare CDN multi-stage Worker facade", () => {
  beforeEach(() => {
    stages.request.mockReset();
    stages.response.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("exports the cached stage as a named WorkerEntrypoint class", () => {
    expect(typeof VinextCachedResponse).toBe("function");
    expect(typeof VinextCachedResponse.prototype.fetch).toBe("function");
  });

  it("exports bypass rendering as a separate named WorkerEntrypoint class", () => {
    expect(typeof VinextUncachedResponse).toBe("function");
    expect(typeof VinextUncachedResponse.prototype.fetch).toBe("function");
  });

  it("lazily invokes the response stage from named-entrypoint props", async () => {
    const request = new Request("https://example.com/page");
    const props = { kind: "pages-page", resolvedUrl: "/page" };
    const response = new Response("rendered");
    stages.response.mockResolvedValue(response);

    const result = await createEntrypoint(responseStageInvocation(props)).fetch(request);

    expect(result).toBe(response);
    const [
      renderedRequest,
      renderedEnv,
      renderedContext,
      renderedProps,
      reverseTransport,
      options,
    ] = stages.response.mock.calls[0]!;
    expect((renderedRequest as Request).url).toBe(request.url);
    expect(renderedEnv).toEqual({ binding: "value" });
    expect(renderedContext).toEqual(expect.objectContaining({ hostRuntime: "worker" }));
    expect(renderedProps).toEqual(props);
    expect(reverseTransport).toEqual(expect.any(Function));
    expect(options).toEqual({ cache: "shared" });
  });

  it.each([200, 204, 404, 503])(
    "stamps named-stage identity on every %s response before cache admission",
    async (status) => {
      vi.stubEnv("__VINEXT_RSC_BUILD_IDENTITY", "current-stage");
      stages.response.mockResolvedValue(
        new Response(status === 204 ? null : "rendered", {
          status,
          headers: { [VINEXT_CDN_BUILD_ID_HEADER]: "forged-stage" },
        }),
      );

      const response = await createEntrypoint({
        ...responseStageInvocation({ kind: "app-page" }),
        expectedResponseStageBuildIdentity: "current-stage",
        options: { cache: "vinext-cloudflare-v1:shared" },
      }).fetch(new Request("https://example.com/page"));

      expect(response.status).toBe(status);
      expect(response.headers.get(VINEXT_CDN_BUILD_ID_HEADER)).toBe("current-stage");
    },
  );

  it("preserves immutable WebSocket upgrades while stamping bypass identity", async () => {
    // No Next.js test port applies: preserving a Workers 101 response across
    // configurable entrypoints is specific to the Cloudflare adapter.
    const OriginalResponse = Response;
    const webSocket = {} as WebSocket;
    class WorkersResponse extends OriginalResponse {
      readonly webSocket: WebSocket | null;
      readonly #workersStatus: number;

      constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: WebSocket | null }) {
        const status = init?.status ?? 200;
        super(body, { ...init, status: status === 101 ? 200 : status });
        this.#workersStatus = status;
        this.webSocket = init?.webSocket ?? null;
      }

      override get status(): number {
        return this.#workersStatus;
      }
    }
    vi.stubGlobal("Response", WorkersResponse);
    vi.stubEnv("__VINEXT_RSC_BUILD_IDENTITY", "current-stage");
    const upgrade = new WorkersResponse(null, { status: 101, webSocket });
    vi.spyOn(upgrade.headers, "set").mockImplementation(() => {
      throw new TypeError("Cannot modify immutable headers");
    });
    stages.response.mockResolvedValue(upgrade);

    const response = (await createUncachedEntrypoint({
      ...responseStageInvocation({ kind: "app-route" }),
      expectedResponseStageBuildIdentity: "current-stage",
      options: { cache: "vinext-cloudflare-v1:bypass" },
    }).fetch(
      new Request("https://example.com/socket", {
        headers: { Upgrade: "websocket" },
      }),
    )) as WorkersResponse;

    expect(response).not.toBe(upgrade);
    expect(response.status).toBe(101);
    expect(response.webSocket).toBe(webSocket);
    expect(response.headers.get(VINEXT_CDN_BUILD_ID_HEADER)).toBe("current-stage");
  });

  it("fails closed when an immutable non-HTTP response cannot be stamped", async () => {
    vi.stubEnv("__VINEXT_RSC_BUILD_IDENTITY", "current-stage");
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-route" }, { cache: "bypass" }),
    );
    stages.response.mockResolvedValue(Response.error());
    const binding = vi.fn(({ props }: { props: unknown }) => ({
      fetch(request: Request) {
        return createUncachedEntrypoint(props).fetch(request);
      },
    }));

    const response = await worker.fetch(
      new Request("https://example.com/error"),
      {},
      { exports: { VinextUncachedResponse: binding } },
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(binding).not.toHaveBeenCalled();
    expect(response.headers.get(VINEXT_CDN_BUILD_ID_HEADER)).toBe("current-stage");
    expect(stages.response).toHaveBeenCalledOnce();
  });

  it.each([
    ["missing", null, "rendered by the gateway"],
    ["different", "previous-stage", "rendered by the gateway"],
    ["matching", "current-stage", "response-stage body"],
  ] as const)(
    "%s named-stage identity is validated before the request stage stamps its own identity",
    async (_label, responseStageIdentity, expectedBody) => {
      vi.stubEnv("__VINEXT_RSC_BUILD_IDENTITY", "current-stage");
      const binding = vi.fn(() => ({
        fetch() {
          return new Response("response-stage body", {
            headers:
              responseStageIdentity === null
                ? undefined
                : { [VINEXT_CDN_BUILD_ID_HEADER]: responseStageIdentity },
          });
        },
      }));
      stages.response.mockResolvedValue(new Response("rendered by the gateway"));
      stages.request.mockImplementation(async (request, _env, _ctx, dispatch) => {
        const response = await dispatch(request, { kind: "app-page" }, { cache: "shared" });
        const headers = new Headers(response.headers);
        // App and Pages request stages apply this public identity after the
        // response transport returns. It must not hide an inner mismatch.
        headers.set(VINEXT_CDN_BUILD_ID_HEADER, "current-stage");
        return new Response(response.body, { headers, status: response.status });
      });

      const response = await worker.fetch(
        new Request("https://example.com/page", { headers: { Accept: "text/html" } }),
        {},
        { exports: { VinextCachedResponse: binding } },
      );

      const fellBack = expectedBody === "rendered by the gateway";
      expect(response.status).toBe(200);
      expect(response.headers.get(VINEXT_CDN_BUILD_ID_HEADER)).toBe("current-stage");
      // A gateway render never went through the shared stage, so it carries
      // no shared browser policy.
      expect(response.headers.get("Cache-Control")).toBe(
        fellBack ? null : "private, max-age=0, must-revalidate",
      );
      await expect(response.text()).resolves.toBe(expectedBody);
      if (fellBack) {
        expect(stages.response).toHaveBeenCalledOnce();
        expect(stages.response.mock.calls[0]![5]).toEqual({ cache: "bypass" });
      } else {
        expect(stages.response).not.toHaveBeenCalled();
      }
    },
  );

  it("renders in the gateway when a rollout routes the loopback to another version (#3623)", async () => {
    // Next.js has no equivalent: the loopback between named Worker
    // entrypoints is Cloudflare-specific. During a single-version rollout the
    // other version's cached stage answers an empty 503 for a mismatched
    // expected identity; the visitor must still get the page.
    vi.stubEnv("__VINEXT_RSC_BUILD_IDENTITY", "current-stage");
    const binding = vi.fn(() => ({
      fetch() {
        return new Response(null, {
          status: 503,
          headers: { "Cache-Control": "no-store", [VINEXT_CDN_BUILD_ID_HEADER]: "next-stage" },
        });
      },
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-route" }, { cache: "shared" }),
    );
    stages.response.mockResolvedValue(Response.json({ session: null }));

    const response = await worker.fetch(
      new Request("https://example.com/api/auth/get-session"),
      {},
      { exports: { VinextCachedResponse: binding } },
    );

    expect(binding).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ session: null });
    expect(response.headers.get(VINEXT_CDN_BUILD_ID_HEADER)).toBe("current-stage");
    expect(stages.response.mock.calls[0]![3]).toEqual({ kind: "app-route" });
    expect(stages.response.mock.calls[0]![5]).toEqual({ cache: "bypass" });
  });

  it("keeps a warm-up on a mismatched loopback retryable instead of rendering", async () => {
    vi.stubEnv("__VINEXT_RSC_BUILD_IDENTITY", "current-stage");
    const binding = vi.fn(() => ({
      fetch() {
        return new Response(null, {
          status: 503,
          headers: { [VINEXT_CDN_BUILD_ID_HEADER]: "next-stage" },
        });
      },
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-page" }, { cache: "shared" }),
    );

    const response = await worker.fetch(
      new Request("https://example.com/page", {
        headers: { "user-agent": "vinext-cloudflare-cdn-warm" },
      }),
      {},
      { exports: { VinextCachedResponse: binding } },
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(stages.response).not.toHaveBeenCalled();
  });

  it("cancels a response from a mismatched named stage", async () => {
    vi.stubEnv("__VINEXT_RSC_BUILD_IDENTITY", "current-stage");
    const cancel = vi.fn();
    const binding = vi.fn(() => ({
      fetch() {
        return new Response(new ReadableStream({ cancel }), {
          headers: { [VINEXT_CDN_BUILD_ID_HEADER]: "previous-stage" },
        });
      },
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-page" }, { cache: "shared" }),
    );
    stages.response.mockResolvedValue(new Response("rendered by current-stage"));

    const response = await worker.fetch(
      new Request("https://example.com/page"),
      {},
      { exports: { VinextCachedResponse: binding } },
    );

    await expect(response.text()).resolves.toBe("rendered by current-stage");
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it("keeps a pre-fix named stage's answer out of the render and Workers Cache admission", async () => {
    // No Next.js test port applies: propagation between named Worker
    // entrypoints and Workers Cache admission is Cloudflare-specific.
    vi.stubEnv("__VINEXT_RSC_BUILD_IDENTITY", "current-stage");
    const cachedResponses = new Map<string, Response>();
    const coldResponseMetadata: {
      edgeCacheControl: string | null;
      identity: string | null;
      status: number;
    }[] = [];
    const renderedBy: string[] = [];
    let coldDispatch = 0;
    const binding = vi.fn(({ props }: { props: unknown }) => ({
      async fetch(request: Request) {
        // The adapter's URL digest already covers the serialized configurable
        // entrypoint props, including the expected response-stage identity.
        const cached = cachedResponses.get(request.url);
        if (cached) return cached.clone();

        const response =
          coldDispatch++ === 0
            ? await new PreFixVinextCachedResponse(props, "previous-stage").fetch(request)
            : await createEntrypoint(props).fetch(request);
        coldResponseMetadata.push({
          edgeCacheControl: response.headers.get("Cloudflare-CDN-Cache-Control"),
          identity: response.headers.get(VINEXT_CDN_BUILD_ID_HEADER),
          status: response.status,
        });
        if (isWorkersCacheAdmissible(response)) {
          cachedResponses.set(request.url, response.clone());
        }
        return response;
      },
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-page" }, { cache: "shared" }),
    );
    stages.response.mockImplementation(() => {
      renderedBy.push("current-stage");
      return new Response("rendered by current-stage", {
        headers: { "Cloudflare-CDN-Cache-Control": "public, max-age=300" },
      });
    });
    const context = { exports: { VinextCachedResponse: binding } };

    // The gateway renders the page itself (#3623), but nothing reaches the
    // other version's cache and the edge policy stays private.
    const first = await worker.fetch(new Request("https://example.com/page"), {}, context);
    expect(first.status).toBe(200);
    await expect(first.text()).resolves.toBe("rendered by current-stage");
    expect(first.headers.get("Cloudflare-CDN-Cache-Control")).toBeNull();
    expect(cachedResponses).toHaveProperty("size", 0);
    expect(coldResponseMetadata).toEqual([
      { edgeCacheControl: null, identity: "previous-stage", status: 400 },
    ]);
    expect(renderedBy).toEqual(["current-stage"]);
    expect(stages.response.mock.calls[0]![5]).toEqual({ cache: "bypass" });

    const retry = await worker.fetch(new Request("https://example.com/page"), {}, context);
    expect(retry.status).toBe(200);
    await expect(retry.text()).resolves.toBe("rendered by current-stage");
    expect(renderedBy).toEqual(["current-stage", "current-stage"]);
    expect(cachedResponses).toHaveProperty("size", 1);
    expect(coldResponseMetadata).toEqual([
      { edgeCacheControl: null, identity: "previous-stage", status: 400 },
      {
        edgeCacheControl: "public, max-age=300",
        identity: "current-stage",
        status: 200,
      },
    ]);

    const hit = await worker.fetch(new Request("https://example.com/page"), {}, context);
    expect(hit.status).toBe(200);
    await expect(hit.text()).resolves.toBe("rendered by current-stage");
    expect(renderedBy).toEqual(["current-stage", "current-stage"]);
    expect(coldDispatch).toBe(2);
  });

  it("partitions cache-facing keys by the opaque response-stage build identity", async () => {
    const cacheFacingUrls: string[] = [];
    const binding = vi.fn(() => ({
      fetch(request: Request) {
        cacheFacingUrls.push(request.url);
        return new Response("cached", {
          headers: {
            [VINEXT_CDN_BUILD_ID_HEADER]: process.env.__VINEXT_RSC_BUILD_IDENTITY!,
          },
        });
      },
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-page", buildId: "pinned-build" }, { cache: "shared" }),
    );

    const context = { exports: { VinextCachedResponse: binding } };
    vi.stubEnv("__VINEXT_RSC_BUILD_IDENTITY", "stage-a");
    await worker.fetch(new Request("https://example.com/page"), {}, context);
    vi.stubEnv("__VINEXT_RSC_BUILD_IDENTITY", "stage-b");
    await worker.fetch(new Request("https://example.com/page"), {}, context);

    expect(cacheFacingUrls).toHaveLength(2);
    expect(cacheFacingUrls[0]).not.toBe(cacheFacingUrls[1]);
  });

  it("retains Cloudflare's private policy on the cache-bearing entrypoint", async () => {
    stages.response.mockResolvedValue(
      new Response("rendered", {
        headers: { "Cloudflare-CDN-Cache-Control": "public, max-age=300" },
      }),
    );

    const response = await createEntrypoint(responseStageInvocation({ kind: "app-page" })).fetch(
      new Request("https://example.com/page"),
    );

    expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBe("public, max-age=300");
  });

  it.each<{ name: string; headers: Record<string, string> }>([
    { name: "a deployment warm-up", headers: { "User-Agent": "vinext-cloudflare-cdn-warm" } },
    {
      name: "the gateway's fill of a page's document",
      headers: { "x-vinext-internal-render-whole-document": "1" },
    },
    { name: "an ETag revalidation", headers: { "If-None-Match": 'W/"stored"' } },
    {
      name: "a Last-Modified revalidation",
      headers: { "If-Modified-Since": "Tue, 06 Oct 2026 00:00:00 GMT" },
    },
  ])("renders an App page document whole for $name", async ({ headers }) => {
    stages.response.mockResolvedValue(new Response("rendered"));

    await createEntrypoint(
      responseStageInvocation({ kind: "app-page", isRscRequest: false }),
    ).fetch(new Request("https://example.com/page", { headers }));

    expect(stages.response.mock.calls[0]?.[5]).toEqual({
      cache: "shared",
      renderWholeDocument: true,
    });
    const stageRequest = stages.response.mock.calls[0]?.[0] as Request;
    expect(stageRequest.headers.has("x-vinext-internal-render-whole-document")).toBe(false);
  });

  it("streams a document whose client forges the whole-document marker", async () => {
    const binding = vi.fn(({ props }: { props: unknown }) => ({
      fetch: (request: Request) => createEntrypoint(props).fetch(request),
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-page", isRscRequest: false }, { cache: "shared" }),
    );
    stages.response.mockResolvedValue(new Response("rendered"));

    await worker.fetch(
      new Request("https://example.com/page", {
        headers: { "x-vinext-internal-render-whole-document": "1" },
      }),
      {},
      { exports: { VinextCachedResponse: binding } },
    );

    expect(stages.response.mock.calls[0]?.[5]).toEqual({ cache: "shared" });
  });

  it.each<{ name: string; props: Record<string, unknown>; headers: Record<string, string> }>([
    {
      name: "a browser request for an App page document",
      props: { kind: "app-page", isRscRequest: false },
      headers: {},
    },
    {
      name: "a warm-up of an App page RSC payload",
      props: { kind: "app-page", isRscRequest: true },
      headers: { "User-Agent": "vinext-cloudflare-cdn-warm" },
    },
    {
      name: "a revalidation of a route handler",
      props: { kind: "app-route-handler" },
      headers: { "If-None-Match": 'W/"stored"' },
    },
  ])("streams $name", async ({ props, headers }) => {
    stages.response.mockResolvedValue(new Response("rendered"));

    await createEntrypoint(responseStageInvocation(props)).fetch(
      new Request("https://example.com/page", { headers }),
    );

    expect(stages.response.mock.calls[0]?.[5]).toEqual({ cache: "shared" });
  });

  it("gives a cacheable App page document a Last-Modified validator", async () => {
    stages.response.mockResolvedValue(
      new Response("rendered", {
        headers: { "Cloudflare-CDN-Cache-Control": "public, max-age=300" },
      }),
    );

    const response = await createEntrypoint(
      responseStageInvocation({ kind: "app-page", isRscRequest: false }),
    ).fetch(new Request("https://example.com/page"));

    const lastModified = response.headers.get("Last-Modified");
    expect(lastModified).not.toBeNull();
    expect(Number.isNaN(Date.parse(lastModified!))).toBe(false);
  });

  it.each<{ name: string; props: Record<string, unknown>; headers: Record<string, string> }>([
    {
      name: "an uncacheable document",
      props: { kind: "app-page", isRscRequest: false },
      headers: { "Cache-Control": "private, no-store" },
    },
    {
      name: "a document with its own validator",
      props: { kind: "app-page", isRscRequest: false },
      headers: { "Cloudflare-CDN-Cache-Control": "public, max-age=300", ETag: '"page"' },
    },
    {
      name: "an RSC payload",
      props: { kind: "app-page", isRscRequest: true },
      headers: { "Cloudflare-CDN-Cache-Control": "public, max-age=300" },
    },
  ])("adds no Last-Modified to $name", async ({ props, headers }) => {
    stages.response.mockResolvedValue(new Response("rendered", { headers }));

    const response = await createEntrypoint(responseStageInvocation(props)).fetch(
      new Request("https://example.com/page"),
    );

    expect(response.headers.get("Last-Modified")).toBeNull();
  });

  it.each<{ name: string; props: Record<string, unknown>; headers: Record<string, string> }>([
    { name: "an unconditional Pages page render", props: { kind: "pages-page" }, headers: {} },
    {
      name: "a Pages page render with If-None-Match",
      props: { kind: "pages-page" },
      headers: { "If-None-Match": 'W/"stored"' },
    },
    {
      name: "a Pages page render with If-Modified-Since",
      props: { kind: "pages-page" },
      headers: { "If-Modified-Since": "Tue, 06 Oct 2026 00:00:00 GMT" },
    },
    {
      name: "a Pages page render with an invalid If-Modified-Since",
      props: { kind: "pages-page" },
      headers: { "If-Modified-Since": "not-a-date" },
    },
    {
      name: "a hybrid Pages page render with If-None-Match",
      props: { kind: "hybrid-pages", resourceKind: "page" },
      headers: { "If-None-Match": 'W/"stored"' },
    },
    {
      name: "a deployment warm-up of a Pages page",
      props: { kind: "pages-page" },
      headers: { "User-Agent": "vinext-cloudflare-cdn-warm" },
    },
    {
      name: "a Pages API route with If-None-Match",
      props: { kind: "pages-api" },
      headers: { "If-None-Match": 'W/"stored"' },
    },
  ])("does not treat $name as a stored-entry regeneration", async ({ props, headers }) => {
    stages.response.mockResolvedValue(new Response("rendered"));

    await createEntrypoint(responseStageInvocation(props)).fetch(
      new Request("https://example.com/page", { headers }),
    );

    expect(stages.response.mock.calls[0]?.[5]).toEqual({ cache: "shared" });
  });

  it.each<{ name: string; props: Record<string, unknown> }>([
    { name: "Pages page", props: { kind: "pages-page" } },
    { name: "hybrid Pages page", props: { kind: "hybrid-pages", resourceKind: "page" } },
  ])("adds no Last-Modified to a cacheable $name render", async ({ props }) => {
    stages.response.mockResolvedValue(
      new Response("rendered", {
        headers: { "Cloudflare-CDN-Cache-Control": "public, max-age=300" },
      }),
    );

    const response = await createEntrypoint(responseStageInvocation(props)).fetch(
      new Request("https://example.com/page"),
    );

    expect(response.headers.get("Last-Modified")).toBeNull();
  });

  it.each<{ name: string; status: number; headers: Record<string, string> }>([
    { name: "an ETag on a cacheable Pages page 404", status: 404, headers: { ETag: '"bot-404"' } },
    {
      name: "a Last-Modified on a cacheable Pages page redirect",
      status: 308,
      headers: { "Last-Modified": "Tue, 06 Oct 2026 00:00:00 GMT" },
    },
  ])("keeps $name", async ({ status, headers }) => {
    stages.response.mockResolvedValue(
      new Response(status === 308 ? null : "body", {
        headers: { ...headers, "Cloudflare-CDN-Cache-Control": "public, max-age=300" },
        status,
      }),
    );

    const response = await createEntrypoint(responseStageInvocation({ kind: "pages-page" })).fetch(
      new Request("https://example.com/page"),
    );

    expect(response.status).toBe(status);
    for (const [name, value] of Object.entries(headers)) {
      expect(response.headers.get(name)).toBe(value);
    }
  });

  it("rejects an expected build identity when the named stage has no identity", async () => {
    const response = await createEntrypoint({
      ...responseStageInvocation({ kind: "app-page" }),
      expectedResponseStageBuildIdentity: "current-stage",
      options: { cache: "vinext-cloudflare-v1:shared" },
    }).fetch(new Request("https://example.com/page"));

    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get(VINEXT_CDN_BUILD_ID_HEADER)).toBeNull();
    expect(stages.response).not.toHaveBeenCalled();
  });

  it.each([null, 42, {}])(
    "rejects malformed expected response-stage identity %j",
    async (expectedResponseStageBuildIdentity) => {
      const response = await createEntrypoint({
        ...responseStageInvocation({ kind: "app-page" }),
        expectedResponseStageBuildIdentity,
      }).fetch(new Request("https://example.com/page"));

      expect(response.status).toBe(400);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(stages.response).not.toHaveBeenCalled();
    },
  );

  it("rejects malformed configurable entrypoint props", async () => {
    const response = await createEntrypoint({
      options: { cache: "invalid" },
      props: {},
      requestUrl: "https://example.com/page",
    }).fetch(new Request("https://example.com/page"));
    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(stages.response).not.toHaveBeenCalled();
  });

  it("rejects cache intent sent to the wrong response entrypoint", async () => {
    const request = new Request("https://example.com/page");
    const [cachedResponse, uncachedResponse] = await Promise.all([
      createEntrypoint({
        ...responseStageInvocation({ kind: "app-page" }),
        options: { cache: "bypass" },
      }).fetch(request),
      createUncachedEntrypoint(responseStageInvocation({ kind: "app-page" })).fetch(request),
    ]);

    expect(cachedResponse.status).toBe(400);
    expect(uncachedResponse.status).toBe(400);
    expect(stages.response).not.toHaveBeenCalled();
  });

  it("routes invalidation from uncached renders through the cache-bearing entrypoint", async () => {
    const purge = vi.fn().mockResolvedValue({ success: true });
    const cachedBinding = vi.fn(() => ({ fetch: vi.fn(), purge }));
    stages.response.mockImplementation((_request, _env, context) => {
      const cache = Reflect.get(context, "cache") as {
        purge(options: { tags: string[] }): unknown;
      };
      return Promise.resolve(cache.purge({ tags: ["updated-tag"] })).then(
        () => new Response("rendered"),
      );
    });
    const entrypoint = Object.assign(Object.create(VinextUncachedResponse.prototype), {
      ctx: {
        exports: { VinextCachedResponse: cachedBinding },
        props: {
          ...responseStageInvocation({ kind: "app-route" }),
          options: { cache: "bypass" },
        },
      },
      env: {},
    }) as VinextUncachedResponse;

    const response = await entrypoint.fetch(new Request("https://example.com/action"));

    await expect(response.text()).resolves.toBe("rendered");
    expect(cachedBinding).toHaveBeenCalledWith({ props: {} });
    expect(purge).toHaveBeenCalledWith({ tags: ["updated-tag"] });

    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-route" }, { cache: "bypass" }),
    );
    const inlineResponse = await worker.fetch(
      new Request("https://example.com/action", { method: "POST" }),
      {},
      { exports: { VinextCachedResponse: cachedBinding } },
    );
    await expect(inlineResponse.text()).resolves.toBe("rendered");
    expect(purge).toHaveBeenCalledTimes(2);
  });

  it("rejects unversioned cache intent when an expected identity is present", async () => {
    vi.stubEnv("__VINEXT_RSC_BUILD_IDENTITY", "current-stage");
    const response = await createEntrypoint({
      ...responseStageInvocation({ kind: "app-page" }),
      expectedResponseStageBuildIdentity: "current-stage",
    }).fetch(new Request("https://example.com/page"));

    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(stages.response).not.toHaveBeenCalled();
  });

  it("rejects versioned wire cache intent without an expected identity", async () => {
    const response = await createEntrypoint({
      ...responseStageInvocation({ kind: "app-page" }),
      options: { cache: "vinext-cloudflare-v1:shared" },
    }).fetch(new Request("https://example.com/page"));

    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(stages.response).not.toHaveBeenCalled();
  });

  it("makes a built stage reject pre-fix gateway props before render or cache admission", async () => {
    vi.stubEnv("__VINEXT_RSC_BUILD_IDENTITY", "current-stage");

    // This is the exact configurable-entrypoint shape serialized by the
    // immediately preceding gateway implementation.
    const response = await createEntrypoint(responseStageInvocation({ kind: "app-page" })).fetch(
      new Request("https://example.com/page"),
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(isWorkersCacheAdmissible(response)).toBe(false);
    expect(stages.response).not.toHaveBeenCalled();
  });

  it("normalizes wire cache intent before nested response-stage dispatch", async () => {
    vi.stubEnv("__VINEXT_RSC_BUILD_IDENTITY", "current-stage");
    stages.response
      .mockImplementationOnce((_request, _env, _context, _props, dispatchRequestStage) =>
        dispatchRequestStage(new Request("https://example.com/nested")),
      )
      .mockResolvedValueOnce(new Response("nested response"));
    stages.request.mockImplementation((request, _env, _context, dispatchResponseStage) =>
      dispatchResponseStage(request, { kind: "app-page" }, { cache: "shared" }),
    );

    const response = await createEntrypoint({
      ...responseStageInvocation({ kind: "app-page" }),
      expectedResponseStageBuildIdentity: "current-stage",
      options: { cache: "vinext-cloudflare-v1:shared" },
    }).fetch(new Request("https://example.com/page"));

    await expect(response.text()).resolves.toBe("nested response");
    expect(stages.response.mock.calls.map((call) => call[5])).toEqual([
      { cache: "shared" },
      { cache: "shared" },
    ]);
  });

  it("dispatches shared work through ctx.exports", async () => {
    const cachedResponse = new Response("cached");
    const fetch = vi.fn().mockResolvedValue(cachedResponse);
    const binding = vi.fn(() => ({ fetch }));
    const params = Object.assign(Object.create(null) as Record<string, string>, { slug: "page" });
    stages.request.mockImplementation((_request, _env, _ctx, dispatch) =>
      dispatch(
        new Request("https://example.com/render"),
        { params, route: "/page" },
        { cache: "shared" },
      ),
    );

    const result = await worker.fetch(
      new Request("https://example.com/page"),
      {},
      {
        exports: { VinextCachedResponse: binding },
      },
    );

    await expect(result.text()).resolves.toBe("cached");
    expect(result.headers.get("Cache-Control")).toBe("private, max-age=0, must-revalidate");
    expect(binding).toHaveBeenCalledWith({
      props: {
        options: { cache: "shared" },
        props: { params: { slug: "page" }, route: "/page" },
        requestMethod: "GET",
        requestUrl: "https://example.com/render",
      },
    });
    expect(fetch).toHaveBeenCalledOnce();
    const cacheRequest = fetch.mock.calls[0]![0] as Request;
    expect(cacheRequest.url).toMatch(
      /^https:\/\/example\.com\/render\?__vinext_cache_key=[0-9a-f]{64}$/,
    );
    expect(stages.response).not.toHaveBeenCalled();
  });

  it("keeps the validators a custom worker entry sets on a streamed shared response (#2947)", async () => {
    // Next.js has no worker entry: this locks in that vinext hands a custom
    // entry its response and never touches what the entry returns.
    const chunks = ["<html>", "streamed", "</html>"];
    const binding = vi.fn(() => ({
      fetch: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
              controller.close();
            },
          }),
          { headers: { "Content-Type": "text/html", "CF-Cache-Status": "MISS" } },
        ),
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-page" }, { cache: "shared" }),
    );
    const customEntry = {
      async fetch(request: Request, env: unknown, ctx: Parameters<typeof worker.fetch>[2]) {
        const response = await worker.fetch(request, env, ctx);
        const bytes = await response.arrayBuffer();
        const headers = new Headers(response.headers);
        headers.set("ETag", 'W/"custom-entry"');
        headers.set("Content-Length", String(bytes.byteLength));
        return new Response(bytes, { status: 200, statusText: response.statusText, headers });
      },
    };

    const response = await customEntry.fetch(
      new Request("https://example.com/en"),
      {},
      { exports: { VinextCachedResponse: binding } },
    );

    expect(response.headers.get("X-Vinext-Cache")).toBe("MISS");
    expect(response.headers.get("ETag")).toBe('W/"custom-entry"');
    expect(response.headers.get("Content-Length")).toBe(String(chunks.join("").length));
    await expect(response.text()).resolves.toBe(chunks.join(""));
  });

  it("returns redirects from shared dispatch instead of following them", async () => {
    // A cache-fronted fetch follows redirects by default. When the render
    // responds with a redirect, following it re-enters the entrypoint for the
    // redirect target while the invocation still describes the original URL,
    // re-rendering the redirect source until the runtime's redirect budget is
    // exhausted (observed as `TypeError: Too many redirects` on any route that
    // redirects unauthenticated visitors, e.g. a CMS admin login gate).
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 307 }));
    const binding = vi.fn(() => ({ fetch }));
    stages.request.mockImplementation((_request, _env, _ctx, dispatch) =>
      dispatch(new Request("https://example.com/admin"), { kind: "app-page" }, { cache: "shared" }),
    );

    const result = await worker.fetch(new Request("https://example.com/admin"), {}, {
      exports: { VinextCachedResponse: binding },
    } as never);

    expect(result.status).toBe(307);
    expect(fetch).toHaveBeenCalledOnce();
    const cacheRequest = fetch.mock.calls[0]![0] as Request;
    expect(cacheRequest.redirect).toBe("manual");
  });

  it.each(["HIT", "MISS", "UPDATING"])(
    "exposes the response-entrypoint %s status through vinext cache headers",
    async (cacheStatus) => {
      const binding = vi.fn(() => ({
        fetch: vi
          .fn()
          .mockResolvedValue(
            new Response("cached", { headers: { "CF-Cache-Status": cacheStatus } }),
          ),
      }));
      stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
        dispatch(request, { kind: "app-page" }, { cache: "shared" }),
      );

      const response = await worker.fetch(
        new Request("https://example.com/page"),
        {},
        { exports: { VinextCachedResponse: binding } },
      );

      expect(response.headers.get("CF-Cache-Status")).toBe(cacheStatus);
      expect(response.headers.get("X-Vinext-Cache")).toBe(cacheStatus);
      expect(response.headers.get("X-Nextjs-Cache")).toBe(cacheStatus);
    },
  );

  it("restamps the entrypoint cache status after outer response composition", async () => {
    const binding = vi.fn(() => ({
      fetch: vi
        .fn()
        .mockResolvedValue(new Response("cached", { headers: { "CF-Cache-Status": "HIT" } })),
    }));
    stages.request.mockImplementation(async (request, _env, _ctx, dispatch) => {
      const response = await dispatch(request, { kind: "app-page" }, { cache: "shared" });
      const headers = new Headers(response.headers);
      headers.set("X-Vinext-Cache", "middleware");
      headers.set("X-Nextjs-Cache", "middleware");
      return new Response(response.body, { headers, status: response.status });
    });

    const response = await worker.fetch(
      new Request("https://example.com/page"),
      {},
      { exports: { VinextCachedResponse: binding } },
    );

    expect(response.headers.get("X-Vinext-Cache")).toBe("HIT");
    expect(response.headers.get("X-Nextjs-Cache")).toBe("HIT");
  });

  it("fails closed when outer response composition collides with shared provenance", async () => {
    const binding = vi.fn(() => ({
      fetch: vi.fn().mockResolvedValue(
        new Response("cached", {
          headers: {
            "Cache-Control": "public, max-age=300",
            "Cache-Tag": "shared-page",
            "CDN-Cache-Control": "public, s-maxage=300",
            "CF-Cache-Status": "HIT",
          },
        }),
      ),
    }));
    stages.request.mockImplementation(async (request, _env, _ctx, dispatch) => {
      const response = await dispatch(request, { kind: "app-page" }, { cache: "shared" });
      const headers = new Headers(response.headers);
      headers.set("x-vinext-cloudflare-shared-response-stage", "middleware");
      headers.set("X-Vinext-Cache", "middleware");
      headers.set("X-Nextjs-Cache", "middleware");
      return new Response(response.body, { headers, status: response.status });
    });

    const response = await worker.fetch(
      new Request("https://example.com/page"),
      {},
      { exports: { VinextCachedResponse: binding } },
    );

    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Cache-Tag")).toBeNull();
    expect(response.headers.get("CDN-Cache-Control")).toBeNull();
    expect(response.headers.get("X-Vinext-Cache")).toBeNull();
    expect(response.headers.get("X-Nextjs-Cache")).toBeNull();
    expect(response.headers.has("x-vinext-cloudflare-shared-response-stage")).toBe(false);
  });

  it("partitions shared dispatches by public request authority", async () => {
    const cacheFacingRequests: Request[] = [];
    const binding = vi.fn(({ props }: { props: unknown }) => ({
      fetch(request: Request) {
        cacheFacingRequests.push(request);
        return createEntrypoint(props).fetch(request);
      },
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-page" }, { cache: "shared" }),
    );
    stages.response.mockImplementation((request) => Response.json({ url: request.url }));

    const responses = [];
    for (const url of ["https://tenant-a.example/page", "https://tenant-b.example/page"]) {
      responses.push(
        await worker.fetch(new Request(url), {}, { exports: { VinextCachedResponse: binding } }),
      );
    }

    expect(cacheFacingRequests).toHaveLength(2);
    expect(cacheFacingRequests[0]?.url).toMatch(
      /^https:\/\/tenant-a\.example\/page\?__vinext_cache_key=[0-9a-f]{64}$/,
    );
    expect(cacheFacingRequests[1]?.url).toMatch(
      /^https:\/\/tenant-b\.example\/page\?__vinext_cache_key=[0-9a-f]{64}$/,
    );
    expect(cacheFacingRequests[0]?.url).not.toBe(cacheFacingRequests[1]?.url);
    await expect(responses[0]?.json()).resolves.toEqual({
      url: "https://tenant-a.example/page",
    });
    await expect(responses[1]?.json()).resolves.toEqual({
      url: "https://tenant-b.example/page",
    });
  });

  // Workers Cache keys the path and query, entrypoint, ctx.props and Worker
  // version, never the host, so a host-free identity in ctx.props and the
  // digest gives every host one entry, as Next.js keys its response cache by
  // pathname. https://developers.cloudflare.com/workers/cache/cache-keys/
  it.each([
    {
      dispatch: (request: Request) => {
        const props = {
          kind: "app-page",
          requestOrigin: new URL(request.url).origin,
          resolvedUrl: "/page?tab=latest",
        };
        return {
          identity: createSharedAppCacheIdentity(
            request,
            props as unknown as SharedAppCacheIdentityProps,
          ),
          props,
        };
      },
      hostOf: (origin: string) => origin,
      hostProp: "requestOrigin",
      kind: "App",
    },
    {
      dispatch: (request: Request) => {
        const props = {
          ...pagesPageProps("/page?tab=latest", null),
          requestHost: new URL(request.url).host,
          sharedAcrossHosts: true,
        };
        return {
          identity: createSharedPagesPageCacheIdentity(
            request,
            props,
            VINEXT_CACHE_IDENTITY_ORIGIN,
          ),
          props,
        };
      },
      hostOf: (origin: string) => new URL(origin).host,
      hostProp: "requestHost",
      kind: "Pages",
    },
  ])(
    "keys a $kind host-free identity once for every host and renders each with its own",
    async ({ dispatch, hostOf, hostProp }) => {
      const cacheFacingRequests: Request[] = [];
      const entrypointProps: unknown[] = [];
      const binding = vi.fn(({ props }: { props: unknown }) => {
        entrypointProps.push(props);
        return {
          fetch(request: Request) {
            cacheFacingRequests.push(request);
            return createEntrypoint(props).fetch(request);
          },
        };
      });
      stages.request.mockImplementation((request: Request, _env, _ctx, dispatchStage) => {
        const { identity, props } = dispatch(request);
        return dispatchStage(request, props, { cache: "shared", cacheIdentity: identity });
      });
      stages.response.mockImplementation((request: Request, _env, _ctx, props) =>
        Response.json({
          dispatchTransport: request.headers.has("x-vinext-internal-dispatch"),
          host: Reflect.get(props as object, hostProp),
          url: request.url,
        }),
      );

      const rendered = [];
      for (const origin of ["https://tenant-a.example", "http://tenant-b.example:8080"]) {
        const response = await worker.fetch(
          new Request(`${origin}/page?tab=latest`),
          {},
          { exports: { VinextCachedResponse: binding } },
        );
        rendered.push(await response.json());
      }

      expect(entrypointProps).toHaveLength(2);
      expect(entrypointProps[0]).toEqual(entrypointProps[1]);
      expect(entrypointProps[0]).toMatchObject({
        props: { [hostProp]: hostOf(VINEXT_CACHE_IDENTITY_ORIGIN) },
        requestUrl: `${VINEXT_CACHE_IDENTITY_ORIGIN}/page?tab=latest`,
        restoresDispatch: true,
      });
      const keys = cacheFacingRequests.map((request) => {
        const url = new URL(request.url);
        const digest = url.searchParams.get("__vinext_cache_key");
        url.searchParams.delete("__vinext_cache_key");
        return { digest, pathAndSearch: `${url.pathname}${url.search}` };
      });
      expect(keys[0]!.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(keys[0]).toEqual(keys[1]);
      expect(keys[0]!.pathAndSearch).toBe("/page?tab=latest");
      expect(rendered).toEqual([
        {
          dispatchTransport: false,
          host: hostOf("https://tenant-a.example"),
          url: "https://tenant-a.example/page?tab=latest",
        },
        {
          dispatchTransport: false,
          host: hostOf("http://tenant-b.example:8080"),
          url: "http://tenant-b.example:8080/page?tab=latest",
        },
      ]);
    },
  );

  it("keys a dispatch by its own host when its identity differs in more than the host", async () => {
    const entrypointProps: unknown[] = [];
    const binding = vi.fn(({ props }: { props: unknown }) => {
      entrypointProps.push(props);
      return { fetch: (request: Request) => createEntrypoint(props).fetch(request) };
    });
    stages.request.mockImplementation((request: Request, _env, _ctx, dispatch) => {
      const props = { kind: "app-page", requestOrigin: new URL(request.url).origin };
      // A query-free identity names another path and query than the dispatch,
      // and one that drops a prop other than the host keys less than it renders.
      const identity =
        new URL(request.url).pathname === "/page"
          ? createSharedAppCacheIdentity(
              new Request("https://example.com/page"),
              props as unknown as SharedAppCacheIdentityProps,
            )
          : {
              ...createSharedAppCacheIdentity(
                request,
                props as unknown as SharedAppCacheIdentityProps,
              ),
              props: { kind: "app-page", requestOrigin: VINEXT_CACHE_IDENTITY_ORIGIN },
            };
      return dispatch(
        request,
        { ...props, resolvedUrl: new URL(request.url).pathname },
        { cache: "shared", cacheIdentity: identity },
      );
    });
    stages.response.mockImplementation(() => new Response("rendered"));

    for (const pathname of ["/page", "/other"]) {
      await worker.fetch(
        new Request(`https://example.com${pathname}?tab=latest`),
        {},
        { exports: { VinextCachedResponse: binding } },
      );
    }

    expect(entrypointProps).toEqual(
      ["/page", "/other"].map((pathname) => ({
        options: { cache: "shared" },
        props: { kind: "app-page", requestOrigin: "https://example.com", resolvedUrl: pathname },
        requestMethod: "GET",
        requestUrl: `https://example.com${pathname}?tab=latest`,
      })),
    );
  });

  it("refuses a host-free invocation whose dispatch restore is missing or names another page", async () => {
    const invocation = {
      ...responseStageInvocation(
        { kind: "app-page", requestOrigin: VINEXT_CACHE_IDENTITY_ORIGIN },
        `${VINEXT_CACHE_IDENTITY_ORIGIN}/page?tab=latest`,
      ),
      restoresDispatch: true,
    };
    const restore = (requestUrl: string) =>
      encodeURIComponent(
        JSON.stringify({ props: { requestOrigin: new URL(requestUrl).origin }, requestUrl }),
      );
    stages.response.mockResolvedValue(new Response("rendered"));

    for (const headers of [
      {} as Record<string, string>,
      { "x-vinext-internal-dispatch": "not-json" },
      { "x-vinext-internal-dispatch": restore("https://tenant.example/other?tab=latest") },
      { "x-vinext-internal-dispatch": restore("https://tenant.example/page?tab=other") },
      {
        "x-vinext-internal-dispatch": encodeURIComponent(
          JSON.stringify({
            props: { kind: "pages-page" },
            requestUrl: "https://tenant.example/page?tab=latest",
          }),
        ),
      },
    ]) {
      const response = await createEntrypoint(invocation).fetch(
        new Request("https://tenant.example/page?tab=latest&__vinext_cache_key=digest", {
          headers,
        }),
      );
      expect(response.status).toBe(400);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(stages.response).not.toHaveBeenCalled();

    const response = await createEntrypoint(invocation).fetch(
      new Request("https://tenant.example/page?tab=latest&__vinext_cache_key=digest", {
        headers: {
          "x-vinext-internal-dispatch": restore("https://tenant.example/page?tab=latest"),
        },
      }),
    );
    await expect(response.text()).resolves.toBe("rendered");
    const [request, , , props] = stages.response.mock.calls[0]!;
    expect((request as Request).url).toBe("https://tenant.example/page?tab=latest");
    expect(props).toEqual({ kind: "app-page", requestOrigin: "https://tenant.example" });
  });

  // The request stage keeps the query of a runtime-check path's dispatch, and
  // drops it only for a static-candidate one (app-rsc-handler.test.ts). So two
  // requests to a runtime-check path that differ only in the query get
  // different Workers Cache keys, and each render sees its own query.
  it("keys runtime-check dispatches by their query and static-candidate dispatches without it", async () => {
    const cacheFacingRequests: Request[] = [];
    const binding = vi.fn(({ props }: { props: unknown }) => ({
      fetch(request: Request) {
        cacheFacingRequests.push(request);
        return createEntrypoint(props).fetch(request);
      },
    }));
    stages.request.mockImplementation((request: Request, _env, _ctx, dispatch) => {
      const url = new URL(request.url);
      // A static-candidate path's dispatch drops the query.
      if (url.pathname === "/static") url.search = "";
      return dispatch(new Request(url, request), { kind: "app-page" }, { cache: "shared" });
    });
    stages.response.mockImplementation((request: Request) => Response.json({ url: request.url }));

    const digests: Record<string, (string | null)[]> = { runtime: [], static: [] };
    const rendered: string[] = [];
    for (const [kind, pathname] of [
      ["runtime", "/runtime"],
      ["static", "/static"],
    ] as const) {
      for (const q of ["a", "b"]) {
        const response = await worker.fetch(
          new Request(`https://example.com${pathname}?q=${q}`),
          {},
          { exports: { VinextCachedResponse: binding } },
        );
        rendered.push(((await response.json()) as { url: string }).url);
        digests[kind]!.push(
          new URL(cacheFacingRequests.at(-1)!.url).searchParams.get("__vinext_cache_key"),
        );
      }
    }

    expect(digests.runtime![0]).toMatch(/^[0-9a-f]{64}$/);
    expect(digests.runtime![1]).toMatch(/^[0-9a-f]{64}$/);
    expect(digests.runtime![0]).not.toBe(digests.runtime![1]);
    expect(digests.static![0]).toMatch(/^[0-9a-f]{64}$/);
    expect(digests.static![0]).toBe(digests.static![1]);
    expect(rendered).toEqual([
      "https://example.com/runtime?q=a",
      "https://example.com/runtime?q=b",
      "https://example.com/static",
      "https://example.com/static",
    ]);
  });

  it("promotes framework Vary selectors into the primary cache identity", async () => {
    const cacheFacingRequests: Request[] = [];
    const binding = vi.fn(() => ({
      fetch(request: Request) {
        cacheFacingRequests.push(request);
        return new Response("cached");
      },
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-page" }, { cache: "shared" }),
    );

    for (const nextUrl of ["/tenant-a", "/tenant-b", "/tenant-a"]) {
      await worker.fetch(
        new Request("https://example.com/page", { headers: { "Next-Url": nextUrl } }),
        {},
        { exports: { VinextCachedResponse: binding } },
      );
    }

    expect(cacheFacingRequests).toHaveLength(3);
    expect(cacheFacingRequests[0]?.url).not.toBe(cacheFacingRequests[1]?.url);
    expect(cacheFacingRequests[2]?.url).toBe(cacheFacingRequests[0]?.url);
  });

  it("passes a navigation's mounted layouts to the render without keying them", async () => {
    // Only a render that's never stored reads them, so every client shares
    // one entry whatever layouts it holds.
    const cacheFacingRequests: Request[] = [];
    const binding = vi.fn(({ props }: { props: unknown }) => ({
      async fetch(request: Request) {
        cacheFacingRequests.push(request);
        return createEntrypoint(props).fetch(request);
      },
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-page" }, { cache: "shared" }),
    );
    stages.response.mockResolvedValue(new Response("rendered"));

    for (const mountedLayouts of ["0123456789abcdef", "fedcba9876543210", null]) {
      await worker.fetch(
        new Request("https://example.com/page", {
          headers: {
            RSC: "1",
            ...(mountedLayouts ? { "X-Vinext-Mounted-Layouts": mountedLayouts } : {}),
          },
        }),
        {},
        { exports: { VinextCachedResponse: binding } },
      );
    }

    expect(cacheFacingRequests).toHaveLength(3);
    expect(new Set(cacheFacingRequests.map((request) => request.url)).size).toBe(1);
    const rendered = stages.response.mock.calls.map(([request]) =>
      (request as Request).headers.get("x-vinext-mounted-layouts"),
    );
    expect(rendered).toEqual(["0123456789abcdef", "fedcba9876543210", null]);
  });

  it("does not expose the inner Cloudflare cache policy after gateway personalization", async () => {
    const binding = vi.fn(() => ({
      fetch: vi.fn().mockResolvedValue(
        new Response("shared", {
          headers: {
            "Cache-Control": "private, max-age=0, must-revalidate",
            "Cloudflare-CDN-Cache-Control": "public, max-age=300",
          },
        }),
      ),
    }));
    stages.request.mockImplementation(async (request, _env, _ctx, dispatch) => {
      const response = await dispatch(request, { kind: "app-page" }, { cache: "shared" });
      const headers = new Headers(response.headers);
      headers.set("x-user-variant", request.headers.get("x-user-variant") ?? "missing");
      return new Response(response.body, { headers, status: response.status });
    });

    const response = await worker.fetch(
      new Request("https://example.com/page", {
        headers: { "x-user-variant": "alice" },
      }),
      {},
      { exports: { VinextCachedResponse: binding } },
    );

    expect(response.headers.get("x-user-variant")).toBe("alice");
    expect(response.headers.get("Cache-Control")).toBe("private, max-age=0, must-revalidate");
    expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBeNull();
    expect(response.headers.get("CDN-Cache-Control")).toBeNull();
    await expect(response.text()).resolves.toBe("shared");
  });

  it.each([
    ["MISS", "max-age=10", "max-age=10"],
    ["HIT", "max-age=10", "max-age=10"],
    ["MISS", "private, max-age=10", "private, max-age=10"],
    ["HIT", "private, max-age=10", "private, max-age=10"],
    ["MISS", "public, max-age=10, no-cache", "public, max-age=10, no-cache"],
    ["HIT", "public, max-age=10, no-cache", "public, max-age=10, no-cache"],
    ["HIT", 'private="ETag", max-age=10', 'private="ETag", max-age=10'],
  ])(
    "preserves browser policy on an unchanged %s with %s",
    async (cacheStatus, cacheControl, expected) => {
      const binding = vi.fn(() => ({
        fetch: vi.fn().mockResolvedValue(
          new Response("shared", {
            headers: {
              "Cache-Control": cacheControl,
              "Cloudflare-CDN-Cache-Control": "public, max-age=3600",
              "CF-Cache-Status": cacheStatus,
            },
          }),
        ),
      }));
      stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
        dispatch(request, { kind: "app-route" }, { cache: "shared" }),
      );

      const response = await worker.fetch(
        new Request("https://example.com/api/data"),
        {},
        {
          exports: { VinextCachedResponse: binding },
        },
      );
      expect(response.headers.get("Cache-Control")).toBe(expected);
      expect(response.headers.get("X-Vinext-Cache")).toBe(cacheStatus);
      expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBeNull();
      expect(response.headers.get("x-vinext-cloudflare-shared-response-stage")).toBeNull();
    },
  );

  it("preserves browser policy when config restores a consumed edge header", async () => {
    const binding = vi.fn(() => ({
      fetch: vi.fn().mockResolvedValue(
        new Response("shared", {
          headers: { "Cache-Control": "public, max-age=300", "CF-Cache-Status": "HIT" },
        }),
      ),
    }));
    stages.request.mockImplementation(async (request, _env, _ctx, dispatch) => {
      const response = await dispatch(request, { kind: "app-route" }, { cache: "shared" });
      response.headers.set("Cloudflare-CDN-Cache-Control", "max-age=3600");
      return response;
    });
    const response = await worker.fetch(
      new Request("https://example.com/api/data"),
      {},
      {
        exports: { VinextCachedResponse: binding },
      },
    );
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBeNull();
  });

  it.each([
    "add",
    "change",
    "remove",
    "cookie",
    "status",
    "remove-vary",
    "qualified-no-cache",
    "private",
  ])("preserves an explicit browser policy after gateway %s", async (mutation) => {
    const binding = vi.fn(() => ({
      fetch: vi.fn().mockResolvedValue(
        new Response("shared", {
          headers: {
            "Cache-Control":
              mutation === "qualified-no-cache"
                ? 'public, max-age=300, no-cache="ETag"'
                : mutation === "private"
                  ? "private, max-age=300"
                  : "max-age=10",
            "X-Route": "shared",
            Vary: "Accept",
          },
        }),
      ),
    }));
    stages.request.mockImplementation(async (request, _env, _ctx, dispatch) => {
      const response = await dispatch(request, { kind: "app-route" }, { cache: "shared" });
      const headers = new Headers(response.headers);
      if (["add", "qualified-no-cache", "private"].includes(mutation))
        headers.set("X-Visitor", "alice");
      if (mutation === "change") headers.set("X-Route", "alice");
      if (mutation === "remove") headers.delete("X-Route");
      if (mutation === "remove-vary") headers.delete("Vary");
      if (mutation === "cookie") headers.set("Set-Cookie", "visitor=alice");
      return new Response(response.body, { headers, status: mutation === "status" ? 201 : 200 });
    });

    const response = await worker.fetch(
      new Request("https://example.com/api/data"),
      {},
      {
        exports: { VinextCachedResponse: binding },
      },
    );
    expect(response.headers.get("Cache-Control")).toBe(
      mutation === "qualified-no-cache"
        ? 'public, max-age=300, no-cache="ETag"'
        : mutation === "private"
          ? "private, max-age=300"
          : "max-age=10",
    );
  });

  it("does not rewrite an unrelated fallback after a speculative shared dispatch", async () => {
    const binding = vi.fn(() => ({
      fetch: vi.fn().mockResolvedValue(
        new Response("discarded", {
          headers: { "Cloudflare-CDN-Cache-Control": "public, max-age=300" },
        }),
      ),
    }));
    stages.request.mockImplementation(async (request, _env, _ctx, dispatch) => {
      const speculative = await dispatch(request, { kind: "app-page" }, { cache: "shared" });
      await speculative.body?.cancel();
      return new Response("asset fallback", {
        headers: {
          "Cache-Control": "public, max-age=3600",
          "Cache-Tag": "asset-fallback",
          "CDN-Cache-Control": "public, s-maxage=3600",
        },
      });
    });

    const response = await worker.fetch(
      new Request("https://example.com/asset"),
      {},
      {
        exports: { VinextCachedResponse: binding },
      },
    );

    expect(binding).toHaveBeenCalledOnce();
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(response.headers.get("CDN-Cache-Control")).toBe("public, s-maxage=3600");
    expect(response.headers.get("Cache-Tag")).toBe("asset-fallback");
  });

  it("consumes shared-stage provenance from an already private response", async () => {
    const binding = vi.fn(() => ({
      fetch: vi
        .fn()
        .mockResolvedValue(new Response("private", { headers: { "Cache-Control": "no-store" } })),
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-page" }, { cache: "shared" }),
    );

    const response = await worker.fetch(
      new Request("https://example.com/private"),
      {},
      {
        exports: { VinextCachedResponse: binding },
      },
    );

    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.has("x-vinext-cloudflare-shared-response-stage")).toBe(false);
  });

  it("keeps Authorization off Workers Cache while restoring and partitioning cold renders", async () => {
    const cacheFacingRequests: Request[] = [];
    const binding = vi.fn(({ props }: { props: unknown }) => ({
      fetch(request: Request) {
        cacheFacingRequests.push(request);
        return createEntrypoint(props).fetch(request);
      },
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-route-handler" }, { cache: "shared" }),
    );
    stages.response.mockImplementation((request) =>
      Response.json({ authorization: request.headers.get("Authorization") }),
    );

    for (const authorization of ["Bearer first", "Bearer second"]) {
      await worker.fetch(
        new Request("https://example.com/authenticated", {
          headers: {
            Authorization: authorization,
            "x-vinext-internal-authorization": "forged",
          },
        }),
        {},
        { exports: { VinextCachedResponse: binding } },
      );
    }

    expect(cacheFacingRequests).toHaveLength(2);
    expect(cacheFacingRequests[0]?.headers.get("Authorization")).toBeNull();
    expect(cacheFacingRequests[1]?.headers.get("Authorization")).toBeNull();
    expect(cacheFacingRequests[0]?.url).not.toBe(cacheFacingRequests[1]?.url);
    expect(
      stages.response.mock.calls.map(([request]) =>
        (request as Request).headers.get("Authorization"),
      ),
    ).toEqual(["Bearer first", "Bearer second"]);
    for (const [request] of stages.response.mock.calls) {
      expect((request as Request).headers.has("x-vinext-internal-authorization")).toBe(false);
    }
  });

  it("keeps browser cache directives off Workers Cache while restoring cold renders", async () => {
    const cacheFacingRequests: Request[] = [];
    const binding = vi.fn(({ props }: { props: unknown }) => ({
      fetch(request: Request) {
        cacheFacingRequests.push(request);
        return createEntrypoint(props).fetch(request);
      },
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-page" }, { cache: "shared" }),
    );
    stages.response.mockImplementation((request) =>
      Response.json({
        cacheControl: request.headers.get("Cache-Control"),
        pragma: request.headers.get("Pragma"),
        cacheControlTransport: request.headers.get("x-vinext-internal-request-cache-control"),
        pragmaTransport: request.headers.get("x-vinext-internal-request-pragma"),
      }),
    );

    const response = await worker.fetch(
      new Request("https://example.com/reload", {
        headers: {
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
          "x-vinext-internal-request-cache-control": "forged-cache-control",
          "x-vinext-internal-request-pragma": "forged-pragma",
        },
      }),
      {},
      { exports: { VinextCachedResponse: binding } },
    );

    expect(cacheFacingRequests).toHaveLength(1);
    expect(cacheFacingRequests[0]?.headers.get("Cache-Control")).toBeNull();
    expect(cacheFacingRequests[0]?.headers.get("Pragma")).toBeNull();
    expect(cacheFacingRequests[0]?.headers.get("x-vinext-internal-request-cache-control")).not.toBe(
      "forged-cache-control",
    );
    expect(cacheFacingRequests[0]?.headers.get("x-vinext-internal-request-pragma")).not.toBe(
      "forged-pragma",
    );
    await expect(response.json()).resolves.toEqual({
      cacheControl: "no-cache",
      pragma: "no-cache",
      cacheControlTransport: null,
      pragmaTransport: null,
    });
  });

  it("keys cached dispatches by route metadata and restores the user-facing URL", async () => {
    const cachedEntrypoint = createEntrypoint(
      responseStageInvocation(
        { kind: "app-page", resolvedUrl: "/rewritten" },
        "https://tenant.example/original?view=one",
      ),
    );
    stages.response.mockResolvedValue(new Response("rendered"));

    await cachedEntrypoint.fetch(
      new Request("https://tenant.example/original?view=one&__vinext_cache_key=transport-digest"),
    );

    const renderedRequest = stages.response.mock.calls[0]![0] as Request;
    expect(renderedRequest.url).toBe("https://tenant.example/original?view=one");
  });

  it("preserves request.cf on misses without fragmenting or replacing the cache key", async () => {
    const cacheFacingRequests: Request[] = [];
    const binding = vi.fn(({ props }: { props: unknown }) => ({
      async fetch(request: Request) {
        cacheFacingRequests.push(request);
        return createEntrypoint(props).fetch(request);
      },
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-route-handler" }, { cache: "shared" }),
    );
    stages.response.mockResolvedValue(new Response("rendered"));
    const requestCfValues = [
      { cacheKey: "attacker-controlled", clientTcpRtt: 12, colo: "LHR", country: "GB" },
      { cacheKey: "other-attacker-key", clientTcpRtt: 87, colo: "SJC", country: "US" },
    ];
    for (const requestCf of requestCfValues) {
      const source = new Request("https://example.com/geo", {
        headers: { "x-vinext-internal-request-cf": "forged" },
      });
      Object.defineProperty(source, "cf", { enumerable: true, value: requestCf });
      await worker.fetch(source, {}, { exports: { VinextCachedResponse: binding } });
    }

    expect(cacheFacingRequests[0]?.url).toMatch(
      /^https:\/\/example\.com\/geo\?__vinext_cache_key=[0-9a-f]{64}$/,
    );
    expect(cacheFacingRequests[1]?.url).toBe(cacheFacingRequests[0]?.url);
    expect(cacheFacingRequests[0]?.headers.get("x-vinext-internal-request-cf")).not.toBe("forged");
    expect(cacheFacingRequests[1]?.headers.get("x-vinext-internal-request-cf")).not.toBe("forged");
    for (const [index, requestCf] of requestCfValues.entries()) {
      const renderedRequest = stages.response.mock.calls[index]![0] as Request;
      expect(renderedRequest.url).toBe("https://example.com/geo");
      expect(Reflect.get(renderedRequest, "cf")).toEqual(requestCf);
      expect(renderedRequest.headers.has("x-vinext-internal-request-cf")).toBe(false);
    }
  });

  it("forces a shared response private when application code reads request.cf", async () => {
    const binding = vi.fn(({ props }: { props: unknown }) => ({
      fetch(request: Request) {
        return createEntrypoint(props).fetch(request);
      },
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-route-handler" }, { cache: "shared" }),
    );
    stages.response.mockImplementation((request) => {
      // Match the framework reconstruction used by Pages Edge APIs and App
      // Route Handlers before user code reads the platform extension.
      const rebuilt = cloneRequestWithUrl(request, `${request.url}?resolved=1`);
      const nextRequest = new NextRequest(rebuilt);
      const country = Reflect.get(nextRequest, "cf")?.country;
      return Response.json(
        { country },
        {
          headers: {
            "Cache-Control": "max-age=0, must-revalidate",
            "CDN-Cache-Control": "public, s-maxage=300",
            "Cloudflare-CDN-Cache-Control": "public, s-maxage=300",
            "Cache-Tag": "geo-response",
          },
        },
      );
    });
    const source = new Request("https://example.com/geo");
    Object.defineProperty(source, "cf", {
      configurable: true,
      enumerable: true,
      value: { country: "GB" },
    });

    const response = await worker.fetch(source, {}, { exports: { VinextCachedResponse: binding } });

    await expect(response.json()).resolves.toEqual({ country: "GB" });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("CDN-Cache-Control")).toBeNull();
    expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBeNull();
    expect(response.headers.get("Cache-Tag")).toBeNull();
  });

  it("keeps the gateway private when transported request.cf remains unread", async () => {
    const binding = vi.fn(({ props }: { props: unknown }) => ({
      fetch(request: Request) {
        return createEntrypoint(props).fetch(request);
      },
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-route-handler" }, { cache: "shared" }),
    );
    stages.response.mockResolvedValue(
      new Response("public", { headers: { "CDN-Cache-Control": "public, s-maxage=300" } }),
    );
    const source = new Request("https://example.com/public");
    Object.defineProperty(source, "cf", {
      configurable: true,
      enumerable: true,
      value: { country: "GB" },
    });

    const response = await worker.fetch(source, {}, { exports: { VinextCachedResponse: binding } });

    expect(response.headers.get("Cache-Control")).toBe("private, max-age=0, must-revalidate");
    expect(response.headers.get("CDN-Cache-Control")).toBeNull();
    await expect(response.text()).resolves.toBe("public");
  });

  it("keeps tagged responses with custom Vary fields private", async () => {
    stages.response.mockResolvedValue(
      new Response("variant", {
        headers: {
          "Cache-Control": "private, max-age=0, must-revalidate",
          "CDN-Cache-Control": "public, max-age=300",
          "Cache-Tag": "variant-specific-tag",
          Vary: "RSC, Accept-Language",
        },
      }),
    );

    const response = await createEntrypoint(responseStageInvocation({ kind: "app-page" })).fetch(
      new Request("https://example.com/page", {
        headers: { "Accept-Language": "en" },
      }),
    );

    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("CDN-Cache-Control")).toBeNull();
    expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBeNull();
    expect(response.headers.get("Cache-Tag")).toBeNull();
    expect(response.headers.get("Vary")).toBe("RSC, Accept-Language");
    await expect(response.text()).resolves.toBe("variant");
  });

  it("retains tagged responses that vary by the host the cache-facing URL keys (#3318)", async () => {
    // Next.js has no Workers Cache: the Vary/Cache-Tag interaction is
    // Cloudflare-specific. Multi-tenant Workers partition by host this way.
    stages.response.mockResolvedValue(
      new Response("tenant page", {
        headers: {
          "CDN-Cache-Control": "public, max-age=300",
          "Cache-Tag": "tenant-tag",
          Vary: `${VINEXT_RSC_VARY_HEADER}, Host`,
        },
      }),
    );

    const response = await createEntrypoint(responseStageInvocation({ kind: "app-page" })).fetch(
      new Request("https://tenant-a.example/page"),
    );

    expect(response.headers.get("Cache-Control")).not.toBe("no-store");
    expect(response.headers.get("CDN-Cache-Control")).toBe("public, max-age=300");
    expect(response.headers.get("Cache-Tag")).toBe("tenant-tag");
  });

  it("warns once when a custom Vary keeps a tagged response out of Workers Cache (#3318)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tagged = () =>
      new Response("variant", {
        headers: { "Cache-Tag": "variant-tag", Vary: "X-Tenant-Plan" },
      });
    stages.response.mockResolvedValueOnce(tagged()).mockResolvedValueOnce(tagged());

    for (let i = 0; i < 2; i++) {
      const response = await createEntrypoint(responseStageInvocation({ kind: "app-page" })).fetch(
        new Request("https://example.com/page"),
      );
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }

    const varyWarnings = warn.mock.calls.filter(([message]) =>
      String(message).includes('"x-tenant-plan"'),
    );
    expect(varyWarnings).toHaveLength(1);
  });

  it("retains tagged responses with framework-owned RSC variance", async () => {
    stages.response.mockResolvedValue(
      new Response("flight", {
        headers: {
          "CDN-Cache-Control": "public, max-age=300",
          "Cache-Tag": "page-tag",
          Vary: VINEXT_RSC_VARY_HEADER,
        },
      }),
    );

    const response = await createEntrypoint(responseStageInvocation({ kind: "app-page" })).fetch(
      new Request("https://example.com/page", { headers: { RSC: "1" } }),
    );

    expect(response.headers.get("CDN-Cache-Control")).toBe("public, max-age=300");
    expect(response.headers.get("Cache-Tag")).toBe("page-tag");
  });

  it("retains untagged responses with application-defined variance", async () => {
    stages.response.mockResolvedValue(
      new Response("localized", {
        headers: {
          "CDN-Cache-Control": "public, max-age=300",
          Vary: "Accept-Language",
        },
      }),
    );

    const response = await createEntrypoint(responseStageInvocation({ kind: "app-route" })).fetch(
      new Request("https://example.com/localized", {
        headers: { "Accept-Language": "en" },
      }),
    );

    expect(response.headers.get("CDN-Cache-Control")).toBe("public, max-age=300");
    expect(response.headers.get("Vary")).toBe("Accept-Language");
  });

  it("strips forged request.cf transport metadata when no platform metadata exists", async () => {
    const binding = vi.fn(({ props }: { props: unknown }) => ({
      fetch(request: Request) {
        return createEntrypoint(props).fetch(request);
      },
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-route-handler" }, { cache: "shared" }),
    );
    stages.response.mockResolvedValue(new Response("rendered"));

    await worker.fetch(
      new Request("https://example.com/geo", {
        headers: { "x-vinext-internal-request-cf": encodeURIComponent('{"country":"forged"}') },
      }),
      {},
      { exports: { VinextCachedResponse: binding } },
    );

    const renderedRequest = stages.response.mock.calls[0]![0] as Request;
    expect(Reflect.get(renderedRequest, "cf")).toBeUndefined();
    expect(renderedRequest.headers.has("x-vinext-internal-request-cf")).toBe(false);
  });

  it("uses distinct cache-facing URLs for Pages HTML, data, and rewrite identities", async () => {
    const seen: string[] = [];
    const binding = vi.fn(() => ({
      fetch(request: Request) {
        seen.push(request.url);
        return new Response("cached");
      },
    }));
    stages.request.mockImplementation(async (_request, _env, _ctx, dispatch) => {
      await dispatch(
        new Request("https://example.com/page"),
        pagesPageProps("/page", { isDataReq: false }),
        { cache: "shared" },
      );
      await dispatch(
        new Request("https://example.com/page"),
        pagesPageProps("/page", { isDataReq: true }),
        { cache: "shared" },
      );
      await dispatch(
        new Request("https://example.com/page"),
        pagesPageProps("/rewritten-a", { isDataReq: false }),
        { cache: "shared" },
      );
      return dispatch(
        new Request("https://example.com/page"),
        pagesPageProps("/rewritten-b", { isDataReq: false }),
        { cache: "shared" },
      );
    });

    await worker.fetch(
      new Request("https://example.com/page"),
      {},
      {
        exports: { VinextCachedResponse: binding },
      },
    );

    expect(seen).toHaveLength(4);
    expect(new Set(seen)).toHaveProperty("size", 4);
  });

  it("partitions and restores HEAD when Workers Cache invokes the entrypoint as GET", async () => {
    const cacheFacingUrls: string[] = [];
    const binding = vi.fn(({ props }: { props: unknown }) => ({
      fetch(request: Request) {
        cacheFacingUrls.push(request.url);
        // Workers Cache shares GET/HEAD entries and a cold HEAD reaches the
        // Worker as GET. Configurable-entrypoint props retain the caller's
        // logical method across that platform conversion.
        return createEntrypoint(props).fetch(new Request(request, { method: "GET" }));
      },
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-route-handler" }, { cache: "shared" }),
    );
    stages.response.mockImplementation((request) => new Response(request.method));

    const context = { exports: { VinextCachedResponse: binding } };
    await worker.fetch(new Request("https://example.com/route"), {}, context);
    await worker.fetch(new Request("https://example.com/route", { method: "HEAD" }), {}, context);

    expect(cacheFacingUrls).toHaveLength(2);
    expect(cacheFacingUrls[0]).not.toBe(cacheFacingUrls[1]);
    expect(stages.response.mock.calls.map(([request]) => request.method)).toEqual(["GET", "HEAD"]);
  });

  it.each(["GET", "HEAD", "POST"])("renders %s bypass work in the gateway", async (method) => {
    // No Next.js test port applies: ctx.exports is a Cloudflare transport detail.
    vi.stubEnv("__VINEXT_RSC_BUILD_IDENTITY", "current-stage");
    const rendered = new Response("private");
    const cachedBinding = vi.fn();
    const uncachedBinding = vi.fn();
    const stageRequest = new Request("https://example.com/render", {
      method,
      headers: { Authorization: "Bearer private", Cookie: "session=private" },
      ...(method === "POST" ? { body: "action body" } : {}),
    });
    const props = { route: "/private" };
    const env = { binding: "value" };
    const waitUntil = vi.fn();
    stages.response.mockResolvedValue(rendered);
    stages.request.mockImplementation((_request, _env, _ctx, dispatch) =>
      dispatch(stageRequest, props, { cache: "bypass" }),
    );

    const result = await worker.fetch(new Request("https://example.com/private"), env, {
      waitUntil,
      exports: {
        VinextCachedResponse: cachedBinding,
        VinextUncachedResponse: uncachedBinding,
      },
    });

    expect(result).toBe(rendered);
    expect(result.headers.get(VINEXT_CDN_BUILD_ID_HEADER)).toBe("current-stage");
    expect(cachedBinding).not.toHaveBeenCalled();
    expect(uncachedBinding).not.toHaveBeenCalled();
    expect(stages.response).toHaveBeenCalledOnce();
    expect(stages.response).toHaveBeenCalledWith(
      stageRequest,
      env,
      expect.objectContaining({ hostRuntime: "worker", waitUntil: expect.any(Function) }),
      props,
      expect.any(Function),
      { cache: "bypass" },
    );
    expect(stages.response.mock.calls[0]![0]).toBe(stageRequest);
    const pending = Promise.resolve();
    stages.response.mock.calls[0]![2].waitUntil(pending);
    expect(waitUntil).toHaveBeenCalledWith(pending);
    await expect(stageRequest.text()).resolves.toBe(method === "POST" ? "action body" : "");
  });

  it("renders bypass work without response entrypoint bindings", async () => {
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "app-page" }, { cache: "bypass" }),
    );
    stages.response.mockResolvedValue(new Response("private"));

    const response = await worker.fetch(new Request("https://example.com/private"), {}, {});

    await expect(response.text()).resolves.toBe("private");
    expect(stages.response).toHaveBeenCalledOnce();
  });

  it("requires the named response entrypoint for readiness bypasses", async () => {
    // No Next.js test port applies: ctx.exports propagation is a Cloudflare
    // deployment boundary.
    vi.stubEnv("__VINEXT_RSC_BUILD_IDENTITY", "current-stage");
    const binding = vi.fn(({ props }: { props: unknown }) => ({
      fetch(request: Request) {
        return createUncachedEntrypoint(props).fetch(request);
      },
    }));
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "pages-prerender-discovery" }, { cache: "bypass" }),
    );
    stages.response.mockResolvedValue(
      new Response(null, {
        status: 204,
        headers: { "Cache-Control": "no-store", "X-Vinext-Prerender-Readiness": "1" },
      }),
    );
    const request = new Request(
      "https://example.com/__vinext/prerender/readiness?attempt=entrypoint",
    );

    const response = await worker.fetch(
      request,
      {},
      { exports: { VinextUncachedResponse: binding } },
    );

    expect(response.status).toBe(204);
    expect(binding).toHaveBeenCalledWith({
      props: {
        expectedResponseStageBuildIdentity: "current-stage",
        options: { cache: "vinext-cloudflare-v1:bypass" },
        props: { kind: "pages-prerender-discovery" },
        requestMethod: "GET",
        requestUrl: request.url,
      },
    });
    expect(stages.response).toHaveBeenCalledOnce();
    expect((stages.response.mock.calls[0]![0] as Request).url).toBe(request.url);
    expect(stages.response.mock.calls[0]![5]).toEqual({ cache: "bypass" });
  });

  it("fails readiness closed when the named response entrypoint is unavailable", async () => {
    stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
      dispatch(request, { kind: "pages-prerender-discovery" }, { cache: "bypass" }),
    );

    const response = await worker.fetch(
      new Request("https://example.com/__vinext/prerender/readiness?attempt=missing"),
      {},
      {},
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(stages.response).not.toHaveBeenCalled();
  });

  it("strips forged transport metadata from bypass and fallback renders", async () => {
    for (const cache of ["bypass", "shared"] as const) {
      const binding = vi.fn(({ props }: { props: unknown }) => ({
        fetch(request: Request) {
          return cache === "shared"
            ? createEntrypoint(props).fetch(request)
            : createUncachedEntrypoint(props).fetch(request);
        },
      }));
      stages.request.mockImplementation((request, _env, _ctx, dispatch) =>
        dispatch(request, { route: "/private" }, { cache }),
      );
      stages.response.mockImplementation((request) =>
        Response.json({
          authorizationTransport: request.headers.get("x-vinext-internal-authorization"),
          dispatchTransport: request.headers.get("x-vinext-internal-dispatch"),
          requestCfTransport: request.headers.get("x-vinext-internal-request-cf"),
        }),
      );

      const response = await worker.fetch(
        new Request("https://example.com/private", {
          headers: {
            "x-vinext-internal-authorization": "forged-authorization",
            "x-vinext-internal-dispatch": "forged-dispatch",
            "x-vinext-internal-request-cf": "forged-request-cf",
          },
        }),
        {},
        {
          exports:
            cache === "shared"
              ? { VinextCachedResponse: binding }
              : { VinextUncachedResponse: binding },
        },
      );

      await expect(response.json()).resolves.toEqual({
        authorizationTransport: null,
        dispatchTransport: null,
        requestCfTransport: null,
      });
      stages.request.mockReset();
      stages.response.mockReset();
    }
  });

  it("fails closed when the required response entrypoint is unavailable", async () => {
    stages.response.mockResolvedValue(
      new Response("rendered", {
        headers: {
          "Cache-Control": "public, max-age=300",
          "CDN-Cache-Control": "public, s-maxage=300",
          "Cloudflare-CDN-Cache-Control": "public, s-maxage=300",
          "Cache-Tag": "private-fallback",
          "CF-Cache-Status": "HIT",
        },
      }),
    );
    stages.request.mockImplementation((_request, _env, _ctx, dispatch) =>
      dispatch(new Request("https://example.com/render"), {}, { cache: "shared" }),
    );

    const response = await worker.fetch(new Request("https://example.com/page"), {}, {});
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("CDN-Cache-Control")).toBeNull();
    expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBeNull();
    expect(response.headers.get("Cache-Tag")).toBeNull();
    expect(response.headers.get("X-Vinext-Cache")).toBeNull();
    expect(response.headers.get("X-Nextjs-Cache")).toBeNull();
    expect(stages.response).not.toHaveBeenCalled();
  });

  it("routes gateway invalidations through the cache-bearing entrypoint", async () => {
    const invalidate = vi.fn().mockResolvedValue({ success: true });
    const defaultInvalidate = vi.fn();
    const binding = vi.fn(() => ({ fetch: vi.fn(), purge: vi.fn(), invalidate }));
    stages.request.mockImplementation((_request, _env, context) =>
      context.cache.invalidate({ tags: ["encoded-tag"] }).then(() => new Response("invalidated")),
    );

    const response = await worker.fetch(
      new Request("https://example.com/revalidate"),
      {},
      {
        cache: { purge: vi.fn(), invalidate: defaultInvalidate },
        exports: { VinextCachedResponse: binding },
      },
    );

    expect(await response.text()).toBe("invalidated");
    expect(binding).toHaveBeenCalledWith({ props: {} });
    expect(invalidate).toHaveBeenCalledWith({ tags: ["encoded-tag"] });
    expect(defaultInvalidate).not.toHaveBeenCalled();
  });

  it("invalidates from the cache-bearing entrypoint, purging when the runtime cannot", async () => {
    const invalidate = vi.fn().mockResolvedValue({ success: true });
    const purge = vi.fn().mockResolvedValue({ success: true });
    const createWithCache = (cache: unknown) =>
      Object.assign(Object.create(VinextCachedResponse.prototype), {
        ctx: { cache },
        env: {},
      }) as VinextCachedResponse;

    await createWithCache({ purge, invalidate }).invalidate({ tags: ["soft"] });
    await createWithCache({ purge }).invalidate({ tags: ["fallback"] });

    expect(invalidate).toHaveBeenCalledWith({ tags: ["soft"] });
    expect(purge).toHaveBeenCalledWith({ tags: ["fallback"] });
    expect(purge).toHaveBeenCalledTimes(1);
  });

  it("routes gateway purges through the cache-bearing entrypoint", async () => {
    const purge = vi.fn().mockResolvedValue({ success: true });
    const defaultPurge = vi.fn();
    const binding = vi.fn(() => ({ fetch: vi.fn(), purge }));
    stages.request.mockImplementation((_request, _env, context) =>
      context.cache.purge({ tags: ["encoded-tag"] }).then(() => new Response("purged")),
    );

    const response = await worker.fetch(
      new Request("https://example.com/revalidate"),
      {},
      {
        cache: { purge: defaultPurge },
        exports: { VinextCachedResponse: binding },
      },
    );

    expect(await response.text()).toBe("purged");
    expect(binding).toHaveBeenCalledWith({ props: {} });
    expect(purge).toHaveBeenCalledWith({ tags: ["encoded-tag"] });
    expect(defaultPurge).not.toHaveBeenCalled();
  });
});

describe("Workers Cache deployment configuration", () => {
  it("disables caching on the gateway and enables only the response entrypoint", () => {
    expect(configureWorkersCacheEntrypoints({ name: "app" })).toMatchObject({
      compatibility_flags: ["enable_ctx_exports"],
      name: "app",
      exports: {
        default: { type: "worker", cache: { enabled: false } },
        VinextCachedResponse: { type: "worker", cache: { enabled: true } },
        VinextUncachedResponse: { type: "worker", cache: { enabled: false } },
      },
    });
  });

  it("preserves unrelated exports and rejects reserved non-Worker exports", () => {
    expect(
      configureWorkersCacheEntrypoints({ exports: { Counter: { type: "durable_object" } } }),
    ).toMatchObject({ exports: { Counter: { type: "durable_object" } } });
    for (const name of ["VinextCachedResponse", "VinextUncachedResponse"]) {
      expect(() =>
        configureWorkersCacheEntrypoints({
          exports: { [name]: { type: "durable_object" } },
        }),
      ).toThrow(/reserved Worker export/);
    }
  });

  it("preserves compatibility flags and rejects an explicit ctx.exports opt-out", () => {
    expect(
      configureWorkersCacheEntrypoints({
        compatibility_date: "2025-11-16",
        compatibility_flags: ["nodejs_compat", "enable_ctx_exports"],
      }).compatibility_flags,
    ).toEqual(["nodejs_compat", "enable_ctx_exports"]);
    expect(
      configureWorkersCacheEntrypoints({
        compatibility_date: "2025-11-17",
        compatibility_flags: ["nodejs_compat", "enable_ctx_exports"],
      }).compatibility_flags,
    ).toEqual(["nodejs_compat"]);
    expect(() =>
      configureWorkersCacheEntrypoints({ compatibility_flags: ["disable_ctx_exports"] }),
    ).toThrow(/requires ctx\.exports/);
  });
});

describe("Workers Cache page parts", () => {
  const pageProps = {
    interceptionContext: null,
    interceptionId: null,
    isRscRequest: false,
    kind: "app-page",
    matchKind: "request",
    mountedSlotsHeader: null,
    renderMode: "navigation",
  };
  const rscPageProps = { ...pageProps, isRscRequest: true };

  beforeEach(() => {
    stages.request.mockReset();
    stages.response.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  type EntrypointCall = { invocation: Record<string, unknown>; request: Request };

  /**
   * Dispatch one shared response stage through the gateway, with each
   * entrypoint call answered by its cache status and recorded.
   */
  async function dispatchPagePart(
    request: Request,
    props: unknown,
    cacheStatuses: string[],
    otherPartBody: () => BodyInit = () => "other part",
    hostFree = false,
  ) {
    const calls: EntrypointCall[] = [];
    const binding = vi.fn(({ props: invocation }: { props: Record<string, unknown> }) => ({
      fetch: vi.fn(async (entrypointRequest: Request) => {
        calls.push({ invocation, request: entrypointRequest });
        const body = calls.length === 1 ? "part" : otherPartBody();
        return new Response(body, {
          headers: { "CF-Cache-Status": cacheStatuses[calls.length - 1] ?? "MISS" },
        });
      }),
    }));
    const pending: Promise<unknown>[] = [];
    stages.request.mockImplementation((stageRequest, _env, _ctx, dispatch) =>
      dispatch(
        stageRequest,
        props,
        hostFree
          ? {
              cache: "shared",
              cacheIdentity: createSharedAppCacheIdentity(
                stageRequest,
                props as SharedAppCacheIdentityProps,
              ),
            }
          : { cache: "shared" },
      ),
    );
    const response = await worker.fetch(request, {}, {
      exports: { VinextCachedResponse: binding },
      waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    } as never);
    await response.text();
    await Promise.all(pending);
    return { calls, response };
  }

  it("stores a page's RSC payload when its document renders for the cache", async () => {
    const { calls, response } = await dispatchPagePart(
      new Request("https://example.com/page", {
        headers: {
          Accept: "text/html",
          "If-Match": '"etag"',
          "If-Modified-Since": "Tue, 06 Oct 2026 00:00:00 GMT",
          "If-None-Match": '"etag"',
          "If-Range": '"etag"',
          "If-Unmodified-Since": "Tue, 06 Oct 2026 00:00:00 GMT",
          Range: "bytes=0-1",
          "User-Agent": "browser",
        },
      }),
      pageProps,
      ["MISS", "MISS"],
    );

    expect(response.headers.get("X-Vinext-Cache")).toBe("MISS");
    expect(calls).toHaveLength(2);
    const other = calls[1]!;
    expect(other.invocation).toMatchObject({
      props: { ...pageProps, isRscRequest: true, renderMode: "navigation" },
      requestMethod: "GET",
      requestUrl: "https://example.com/page?_rsc",
    });
    expect(other.request.headers.get("RSC")).toBe("1");
    expect(other.request.headers.get("User-Agent")).toBe("browser");
    for (const name of [
      "If-Match",
      "If-Modified-Since",
      "If-None-Match",
      "If-Range",
      "If-Unmodified-Since",
      "Range",
    ]) {
      expect(other.request.headers.get(name)).toBeNull();
    }
    expect(other.request.headers.has("x-vinext-internal-render-whole-document")).toBe(false);
  });

  it("stores a page's document when its RSC payload renders for the cache", async () => {
    const { calls } = await dispatchPagePart(
      new Request("https://example.com/page?_rsc", {
        headers: {
          RSC: "1",
          "Next-Router-State-Tree": "tree",
          "User-Agent": "browser",
          "x-deployment-id": "deployment",
        },
      }),
      rscPageProps,
      ["UPDATING", "UPDATING"],
    );

    expect(calls).toHaveLength(2);
    const other = calls[1]!;
    expect(other.invocation).toMatchObject({
      props: pageProps,
      requestUrl: "https://example.com/page",
    });
    for (const name of VINEXT_RSC_VARY_HEADER.split(",")) {
      expect(other.request.headers.get(name.trim())).toBeNull();
    }
    expect(other.request.headers.get("User-Agent")).toBe("browser");
    expect(other.request.headers.get("x-deployment-id")).toBeNull();
    // No client waits on this document, so the entrypoint renders it whole.
    expect(other.request.headers.get("x-vinext-internal-render-whole-document")).toBe("1");
  });

  it.each([
    ["document", "https://example.com/page", pageProps],
    ["RSC payload", "https://example.com/page?_rsc", rscPageProps],
  ])(
    "gives the other part the cf properties of a request for the %s",
    async (_part, url, props) => {
      const requestCf = { country: "NZ" };
      const request = new Request(url, { headers: { RSC: "1" } });
      Object.defineProperty(request, "cf", { enumerable: true, value: requestCf });

      const { calls } = await dispatchPagePart(request, props, ["MISS", "MISS"]);

      expect(calls).toHaveLength(2);
      const transported = calls[1]!.request.headers.get("x-vinext-internal-request-cf");
      expect(JSON.parse(decodeURIComponent(transported!))).toEqual(requestCf);
    },
  );

  it("fetches the other part under the entry its own request reads", async () => {
    const { calls } = await dispatchPagePart(
      new Request("https://example.com/page?x=1", { headers: { "User-Agent": "browser" } }),
      pageProps,
      ["MISS", "HIT"],
    );
    const { calls: rscCalls } = await dispatchPagePart(
      new Request("https://example.com/page?x=1&_rsc", {
        headers: { Accept: "text/x-component", RSC: "1", "User-Agent": "browser" },
      }),
      rscPageProps,
      ["HIT"],
    );

    expect(calls[1]!.request.url).toBe(rscCalls[0]!.request.url);
    expect(new URL(calls[1]!.request.url).searchParams.get("__vinext_cache_key")).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  it("fetches the other part under the host-free entry a request for it from any host reads", async () => {
    const { calls } = await dispatchPagePart(
      new Request("https://tenant-a.example/page?x=1", { headers: { "User-Agent": "browser" } }),
      { ...pageProps, requestOrigin: "https://tenant-a.example" },
      ["MISS", "HIT"],
      undefined,
      true,
    );
    const { calls: rscCalls } = await dispatchPagePart(
      new Request("http://tenant-b.example:8080/page?x=1&_rsc", {
        headers: { Accept: "text/x-component", RSC: "1", "User-Agent": "browser" },
      }),
      { ...rscPageProps, requestOrigin: "http://tenant-b.example:8080" },
      ["HIT"],
      undefined,
      true,
    );

    expect(calls).toHaveLength(2);
    const other = calls[1]!;
    expect(other.invocation).toMatchObject({
      props: { isRscRequest: true, requestOrigin: VINEXT_CACHE_IDENTITY_ORIGIN },
      requestUrl: `${VINEXT_CACHE_IDENTITY_ORIGIN}/page?x=1&_rsc`,
      restoresDispatch: true,
    });
    expect(other.invocation).toEqual(rscCalls[0]!.invocation);
    // Workers Cache leaves the host out of its key.
    const pathAndSearch = (request: Request) => {
      const url = new URL(request.url);
      return `${url.pathname}${url.search}`;
    };
    expect(pathAndSearch(other.request)).toBe(pathAndSearch(rscCalls[0]!.request));
    // The other part still renders with the host whose request filled it.
    expect(
      JSON.parse(decodeURIComponent(other.request.headers.get("x-vinext-internal-dispatch")!)),
    ).toEqual({
      props: { requestOrigin: "https://tenant-a.example" },
      requestUrl: "https://tenant-a.example/page?x=1&_rsc",
    });
  });

  it("reads the other part's body to the end, so Workers Cache stores it", async () => {
    let finished = false;
    await dispatchPagePart(
      new Request("https://example.com/page"),
      pageProps,
      ["MISS", "MISS"],
      () =>
        new ReadableStream({
          pull(controller) {
            finished = true;
            controller.enqueue(new TextEncoder().encode("payload"));
            controller.close();
          },
        }),
    );
    expect(finished).toBe(true);
  });

  it.each(["HIT", "REVALIDATED", "BYPASS", "DYNAMIC", "STALE"])(
    "fetches no other part for a %s",
    async (cacheStatus) => {
      const { calls } = await dispatchPagePart(new Request("https://example.com/page"), pageProps, [
        cacheStatus,
      ]);
      expect(calls).toHaveLength(1);
    },
  );

  it.each([
    ["a prefetch shell", { ...rscPageProps, renderMode: "prefetch-loading-shell" }],
    ["an interception", { ...rscPageProps, interceptionContext: "/feed" }],
    ["mounted slots", { ...rscPageProps, mountedSlotsHeader: "@modal" }],
    ["an unmatched page", { ...pageProps, matchKind: "raw-request" }],
    ["a route handler", { kind: "app-route" }],
  ])("fetches no other part for %s", async (_name, props) => {
    const { calls } = await dispatchPagePart(
      new Request("https://example.com/page?_rsc", { headers: { RSC: "1" } }),
      props,
      ["MISS"],
    );
    expect(calls).toHaveLength(1);
  });

  it("leaves a deployment warm-up to request both parts itself", async () => {
    const { calls } = await dispatchPagePart(
      new Request("https://example.com/page", {
        headers: { "User-Agent": "vinext-cloudflare-cdn-warm" },
      }),
      pageProps,
      ["MISS"],
    );
    expect(calls).toHaveLength(1);
  });

  it("logs a failed other part without failing the response", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { response } = await dispatchPagePart(
      new Request("https://example.com/page"),
      pageProps,
      ["MISS", "MISS"],
      () => {
        throw new Error("render failed");
      },
    );
    expect(response.status).toBe(200);
    expect(error).toHaveBeenCalledWith(
      "[vinext] Workers Cache could not store a page's other part:",
      expect.any(Error),
    );
  });
});
