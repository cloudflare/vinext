import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  maybeGetSkewProtectionResponse,
  parseSkewProtectionConfig,
  serializeSkewProtectionConfig,
  versionPreviewHostname,
  VINEXT_SKEW_PROTECTION_VAR,
  type SkewProtectionConfig,
} from "../packages/vinext/src/server/skew-protection.js";
import {
  assertSkewProtectionRequirements,
  buildWranglerVarArgs,
  getExistingDeploymentMapping,
  listWorkerVersions,
  readBuildOutputSkewProtectionTarget,
  resolveSkewProtectionVar,
  updateDeploymentMapping,
  writeBuildOutputSkewProtectionVar,
  type SkewProtectionApi,
  type SkewProtectionRequirements,
} from "../packages/cloudflare/src/skew-protection.js";
import {
  buildWranglerDeployArgs,
  deploy,
  parseDeployArgs,
} from "../packages/cloudflare/src/deploy.js";
import { buildWranglerVersionUploadArgs } from "../packages/cloudflare/src/version-deploy.js";

// Aligned with OpenNext's skew protection (@opennextjs/cloudflare,
// src/cli/templates/skew-protection.ts for the runtime and
// src/cli/commands/skew-protection.ts for the deploy-time mapping).

const VERSION_1 = "a1b2c3d4-0000-4000-8000-000000000001";
const VERSION_2 = "e5f6a7b8-0000-4000-8000-000000000002";

function skewEnv(deployments: Record<string, string>): Record<string, string> {
  const config: SkewProtectionConfig = {
    v: 1,
    workerName: "my-app",
    subdomain: "acme",
    deployments,
  };
  return { [VINEXT_SKEW_PROTECTION_VAR]: serializeSkewProtectionConfig(config) };
}

describe("skew protection runtime", () => {
  beforeEach(() => {
    vi.stubEnv("__VINEXT_DEPLOYMENT_ID", "dpl-3");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const env = skewEnv({ "dpl-3": "current", "dpl-2": VERSION_2, "dpl-1": VERSION_1 });

  it("proxies a request naming an older deployment to that version's preview URL, without origin", async () => {
    const fetchImpl = vi.fn(async (request: Request | string | URL, init?: RequestInit) => {
      const forwarded = new Request(request as Request, init);
      return Response.json({
        origin: forwarded.headers.get("origin"),
        url: forwarded.url,
        method: forwarded.method,
        deployment: forwarded.headers.get("x-deployment-id"),
      });
    });
    const request = new Request("https://shop.example/products?id=1", {
      method: "POST",
      headers: { "x-deployment-id": "dpl-2", origin: "https://shop.example" },
      body: "action",
    });

    const response = maybeGetSkewProtectionResponse(
      request,
      env,
      { hostRuntime: "worker" },
      "worker",
      fetchImpl as unknown as typeof fetch,
    );

    expect(response).toBeDefined();
    expect(await (await response!).json()).toEqual({
      deployment: "dpl-2",
      method: "POST",
      origin: null,
      url: "https://e5f6a7b8-my-app.acme.workers.dev/products?id=1",
    });
  });

  it("reads the deployment from ?dpl= on asset URLs", async () => {
    const fetchImpl = vi.fn(async (request: Request | string | URL) =>
      Response.json({ url: (request as Request).url }),
    );
    const response = maybeGetSkewProtectionResponse(
      new Request("https://shop.example/_next/static/chunks/app.js?dpl=dpl-1"),
      env,
      undefined,
      "worker",
      fetchImpl as unknown as typeof fetch,
    );
    expect(await (await response!).json()).toEqual({
      url: "https://a1b2c3d4-my-app.acme.workers.dev/_next/static/chunks/app.js?dpl=dpl-1",
    });
  });

  it("lets this version answer its own, an unknown or a current deployment", () => {
    const fetchImpl = vi.fn();
    for (const deploymentId of ["dpl-3", "dpl-unknown"]) {
      expect(
        maybeGetSkewProtectionResponse(
          new Request("https://shop.example/", { headers: { "x-deployment-id": deploymentId } }),
          env,
          undefined,
          "worker",
          fetchImpl as unknown as typeof fetch,
        ),
      ).toBeUndefined();
    }
    // A mapping read before this version's deploymentId was rebuilt in.
    expect(
      maybeGetSkewProtectionResponse(
        new Request("https://shop.example/", { headers: { "x-deployment-id": "dpl-9" } }),
        skewEnv({ "dpl-9": "current" }),
        undefined,
        "worker",
        fetchImpl as unknown as typeof fetch,
      ),
    ).toBeUndefined();
    expect(
      maybeGetSkewProtectionResponse(
        new Request("https://shop.example/"),
        env,
        undefined,
        "worker",
        fetchImpl as unknown as typeof fetch,
      ),
    ).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("serves workers.dev hosts, localhost, Node hosts and Workers without the variable as they are", () => {
    const fetchImpl = vi.fn();
    const old = { headers: { "x-deployment-id": "dpl-1" } };
    const cases: [Request, unknown, object | undefined, "node" | "worker"][] = [
      // Where the proxied request itself lands.
      [new Request("https://e5f6a7b8-my-app.acme.workers.dev/", old), env, undefined, "worker"],
      [new Request("http://localhost:8787/", old), env, undefined, "worker"],
      [new Request("https://shop.example/", old), env, { hostRuntime: "node" }, "worker"],
      // A multi-stage handler without a host runtime is a Node host.
      [new Request("https://shop.example/", old), env, {}, "node"],
      [new Request("https://shop.example/", old), {}, undefined, "worker"],
      [new Request("https://shop.example/", old), undefined, undefined, "worker"],
    ];
    for (const [request, workerEnv, ctx, defaultHostRuntime] of cases) {
      expect(
        maybeGetSkewProtectionResponse(
          request,
          workerEnv,
          ctx,
          defaultHostRuntime,
          fetchImpl as unknown as typeof fetch,
        ),
      ).toBeUndefined();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("parses only a variable vinext wrote", () => {
    expect(parseSkewProtectionConfig(undefined)).toBeNull();
    expect(parseSkewProtectionConfig("{")).toBeNull();
    expect(parseSkewProtectionConfig(JSON.stringify({ "dpl-1": "current" }))).toBeNull();
    expect(
      parseSkewProtectionConfig(
        JSON.stringify({ v: 1, workerName: "w", subdomain: "s", deployments: { a: 1 } }),
      ),
    ).toBeNull();
    expect(
      parseSkewProtectionConfig(
        JSON.stringify({ v: 1, workerName: "w", subdomain: "s.workers.dev", deployments: {} }),
      ),
    ).toEqual({ v: 1, workerName: "w", subdomain: "s", deployments: {} });
  });

  it("names a version's preview host the way Cloudflare does", () => {
    expect(versionPreviewHostname(VERSION_1, { workerName: "my-app", subdomain: "acme" })).toBe(
      "a1b2c3d4-my-app.acme.workers.dev",
    );
  });
});

describe("updateDeploymentMapping (OpenNext's)", () => {
  it("starts a mapping with the new deployment as current", () => {
    expect(updateDeploymentMapping({}, [], "dpl-1")).toEqual({ "dpl-1": "current" });
  });

  it("pins the previous current deployment to the newest version", () => {
    expect(updateDeploymentMapping({ "dpl-1": "current" }, [{ id: VERSION_1 }], "dpl-2")).toEqual({
      "dpl-2": "current",
      "dpl-1": VERSION_1,
    });
  });

  it("drops deployments whose version is no longer listed", () => {
    expect(
      updateDeploymentMapping(
        { "dpl-3": "current", "dpl-2": VERSION_2, "dpl-1": VERSION_1 },
        [{ id: "c0ffee00-0000-4000-8000-000000000003" }, { id: VERSION_2 }],
        "dpl-4",
      ),
    ).toEqual({
      "dpl-4": "current",
      "dpl-3": "c0ffee00-0000-4000-8000-000000000003",
      "dpl-2": VERSION_2,
    });
  });
});

type Route = (url: URL) => { status?: number; body: unknown };

function fakeApi(route: Route): SkewProtectionApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    accountId: "acc",
    apiToken: "token",
    calls,
    sleep: async () => {},
    fetch: (async (input: Request | string | URL, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      calls.push(`${url.pathname}${url.search}`);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token");
      const { status = 200, body } = route(url);
      return Response.json(body, { status });
    }) as typeof fetch,
  };
}

function ok(result: unknown, totalPages?: number) {
  return {
    body: {
      success: true,
      errors: [],
      result,
      ...(totalPages === undefined ? {} : { result_info: { total_pages: totalPages } }),
    },
  };
}

const NOW = Date.parse("2026-12-08T12:00:00Z");
const hoursAgo = (hours: number) => new Date(NOW - hours * 3600 * 1000).toISOString();

describe("listWorkerVersions (OpenNext's)", () => {
  it("lists upload versions newest first across pages, within the age and count limits", async () => {
    const api = fakeApi((url) => {
      const page = url.searchParams.get("page");
      if (page === "1") {
        return ok(
          {
            items: [
              {
                id: "v-secret",
                metadata: {
                  created_on: hoursAgo(1),
                  annotations: { "workers/triggered_by": "secret" },
                },
              },
              {
                id: "v-new",
                metadata: {
                  created_on: hoursAgo(2),
                  annotations: { "workers/triggered_by": "version_upload" },
                },
              },
            ],
          },
          2,
        );
      }
      return ok(
        {
          items: [
            { id: "v-old", metadata: { created_on: hoursAgo(3) } },
            { id: "v-expired", metadata: { created_on: hoursAgo(24 * 8) } },
          ],
        },
        2,
      );
    });

    expect(
      await listWorkerVersions("my-app", api, { afterTimeMs: NOW - 7 * 24 * 3600 * 1000 }),
    ).toEqual([
      { id: "v-new", createdOnMs: Date.parse(hoursAgo(2)) },
      { id: "v-old", createdOnMs: Date.parse(hoursAgo(3)) },
    ]);
    expect(api.calls).toEqual([
      "/client/v4/accounts/acc/workers/scripts/my-app/versions?page=1",
      "/client/v4/accounts/acc/workers/scripts/my-app/versions?page=2",
    ]);
  });

  it("stops at the version limit and treats a never-deployed Worker as having none", async () => {
    const many = fakeApi(() =>
      ok(
        { items: [1, 2, 3].map((n) => ({ id: `v${n}`, metadata: { created_on: hoursAgo(n) } })) },
        1,
      ),
    );
    expect(
      (await listWorkerVersions("my-app", many, { afterTimeMs: 0, maxNumberOfVersions: 2 })).map(
        (version) => version.id,
      ),
    ).toEqual(["v1", "v2"]);

    const missing = fakeApi(() => ({
      status: 404,
      body: { success: false, errors: [{ code: 10007, message: "not found" }], result: null },
    }));
    expect(await listWorkerVersions("my-app", missing)).toEqual([]);
  });

  it("retries a 5xx and gives up on other errors", async () => {
    let attempts = 0;
    const flaky = fakeApi(() => {
      attempts++;
      return attempts === 1
        ? { status: 503, body: { success: false, errors: [], result: null } }
        : ok({ items: [] });
    });
    expect(await listWorkerVersions("my-app", flaky)).toEqual([]);
    expect(attempts).toBe(2);

    const forbidden = fakeApi(() => ({
      status: 403,
      body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
    }));
    await expect(listWorkerVersions("my-app", forbidden)).rejects.toThrow(
      "Cloudflare API request failed with status 403: Authentication error [code: 10000]",
    );
  });
});

describe("resolveSkewProtectionVar", () => {
  function versionsApi(mapping: Record<string, string> | null) {
    return fakeApi((url) => {
      if (url.pathname.endsWith("/workers/subdomain")) return ok({ subdomain: "acme" });
      if (url.pathname.endsWith(`/versions/${VERSION_2}`)) {
        return ok({
          id: VERSION_2,
          resources: {
            bindings:
              mapping === null
                ? []
                : [
                    {
                      name: VINEXT_SKEW_PROTECTION_VAR,
                      type: "plain_text",
                      text: serializeSkewProtectionConfig({
                        v: 1,
                        workerName: "my-app",
                        subdomain: "acme",
                        deployments: mapping,
                      }),
                    },
                  ],
          },
        });
      }
      return ok(
        {
          items: [
            { id: VERSION_2, metadata: { created_on: hoursAgo(1) } },
            { id: VERSION_1, metadata: { created_on: hoursAgo(2) } },
          ],
        },
        1,
      );
    });
  }

  it("records the new deployment as current and the previous one on its version", async () => {
    const value = await resolveSkewProtectionVar({
      api: versionsApi({ "dpl-2": "current", "dpl-1": VERSION_1 }),
      deploymentId: "dpl-3",
      workerName: "my-app",
      now: NOW,
    });
    expect(parseSkewProtectionConfig(value)).toEqual({
      v: 1,
      workerName: "my-app",
      subdomain: "acme",
      deployments: { "dpl-3": "current", "dpl-2": VERSION_2, "dpl-1": VERSION_1 },
    });
  });

  it("reads an empty mapping from a version deployed without skew protection", async () => {
    expect(await getExistingDeploymentMapping("my-app", VERSION_2, versionsApi(null))).toEqual({});
  });

  it("refuses a deploymentId that was already deployed", async () => {
    await expect(
      resolveSkewProtectionVar({
        api: versionsApi({ "dpl-2": "current" }),
        deploymentId: "dpl-2",
        workerName: "my-app",
        now: NOW,
      }),
    ).rejects.toThrow('The deploymentId "dpl-2" was already deployed');
  });
});

describe("skew protection requirements", () => {
  const complete: SkewProtectionRequirements = {
    deploymentId: "dpl-1",
    previewUrls: true,
    apiToken: "token",
    accountId: "acc",
    workerName: "my-app",
    configHint: '`"preview_urls": true` in your Wrangler config',
  };

  it("passes when every requirement is met", () => {
    expect(() => assertSkewProtectionRequirements(complete)).not.toThrow();
  });

  it("names every missing requirement, Preview URLs and the API token included", () => {
    let message = "";
    try {
      assertSkewProtectionRequirements({
        ...complete,
        deploymentId: undefined,
        previewUrls: false,
        apiToken: undefined,
        accountId: undefined,
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("--skew-protection is missing what it needs");
    expect(message).toContain("Set `deploymentId` in your Next.js config");
    expect(message).toContain(
      'Turn on Preview URLs (`"preview_urls": true` in your Wrangler config)',
    );
    expect(message).toContain("Set CLOUDFLARE_API_TOKEN");
    expect(message).toContain("Set CLOUDFLARE_ACCOUNT_ID");
  });

  it("is rejected for Worker Preview deployments", async () => {
    await expect(
      deploy({ root: os.tmpdir(), target: { type: "preview" }, skewProtection: true }),
    ).rejects.toThrow("Worker Preview deployments do not support: skewProtection.");
  });
});

describe("skew protection deploy wiring", () => {
  it("parses the flags", () => {
    expect(
      parseDeployArgs([
        "--skew-protection",
        "--skew-protection-max-versions",
        "5",
        "--skew-protection-max-age-days",
        "3",
      ]),
    ).toMatchObject({
      skewProtection: true,
      skewProtectionMaxVersions: 5,
      skewProtectionMaxAgeDays: 3,
    });
    expect(parseDeployArgs([]).skewProtection).toBe(false);
  });

  it("passes the variable to wrangler deploy and wrangler versions upload with --var", () => {
    const value = serializeSkewProtectionConfig({
      v: 1,
      workerName: "my-app",
      subdomain: "acme",
      deployments: { "dpl-1": "current" },
    });
    const vars = { [VINEXT_SKEW_PROTECTION_VAR]: value };
    const expected = ["--var", `${VINEXT_SKEW_PROTECTION_VAR}:${value}`];

    expect(buildWranglerVarArgs(vars)).toEqual(expected);
    expect(buildWranglerDeployArgs({ vars }).args).toEqual(["deploy", ...expected]);
    expect(buildWranglerVersionUploadArgs({ vars }).args).toEqual([
      "versions",
      "upload",
      ...expected,
    ]);
    expect(buildWranglerDeployArgs({}).args).toEqual(["deploy"]);
  });

  it("keeps a JSON value with colons intact through Wrangler's --var parsing", () => {
    // Wrangler 4.153.0's collectKeyValues (src/utils/collectKeyValues.ts,
    // wrangler-dist/cli.js:221267), used by deploy and versions upload.
    const collectKeyValues = (array: string[]) =>
      array.reduce<Record<string, string>>((records, entry) => {
        const [key, ...value] = entry.split(":");
        records[key!] = value.join(":");
        return records;
      }, {});
    const value = serializeSkewProtectionConfig({
      v: 1,
      workerName: "my-app",
      subdomain: "acme",
      deployments: { "dpl:2026-12-08T12:00:00Z": "current", "dpl-1": VERSION_1 },
    });
    const args = buildWranglerVarArgs({ [VINEXT_SKEW_PROTECTION_VAR]: value });
    const vars = collectKeyValues(args.filter((_, index) => index % 2 === 1));

    expect(vars).toEqual({ [VINEXT_SKEW_PROTECTION_VAR]: value });
    expect(parseSkewProtectionConfig(vars[VINEXT_SKEW_PROTECTION_VAR])?.deployments).toEqual({
      "dpl:2026-12-08T12:00:00Z": "current",
      "dpl-1": VERSION_1,
    });
  });

  describe("cf Build Output", () => {
    let root: string;
    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-skew-"));
      const workerDir = path.join(root, ".cloudflare/output/v0/workers/default");
      fs.mkdirSync(workerDir, { recursive: true });
      fs.writeFileSync(
        path.join(workerDir, "worker.config.json"),
        JSON.stringify({
          name: "my-app",
          previewUrls: true,
          env: { API: { type: "text", value: "https://api.example" } },
        }),
      );
    });
    afterEach(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    it("writes the variable as a text binding next to the Worker's own", () => {
      writeBuildOutputSkewProtectionVar(root, '{"v":1}');
      const config = JSON.parse(
        fs.readFileSync(
          path.join(root, ".cloudflare/output/v0/workers/default/worker.config.json"),
          "utf8",
        ),
      );
      expect(config.env).toEqual({
        API: { type: "text", value: "https://api.example" },
        [VINEXT_SKEW_PROTECTION_VAR]: { type: "text", value: '{"v":1}' },
      });
      expect(config.name).toBe("my-app");
    });

    it("reads whether the Worker serves Preview URLs", () => {
      expect(readBuildOutputSkewProtectionTarget(root)).toEqual({
        accountId: undefined,
        previewUrls: true,
      });
      fs.writeFileSync(
        path.join(root, ".cloudflare/output/v0/workers/default/worker.config.json"),
        JSON.stringify({ name: "my-app", accountId: "acc" }),
      );
      expect(readBuildOutputSkewProtectionTarget(root)).toEqual({
        accountId: "acc",
        previewUrls: false,
      });
    });
  });
});
