/**
 * compiler.define / compiler.defineServer tests.
 *
 * Verifies that vinext forwards `next.config.compiler.define` to Vite's
 * top-level `define` (applies to client + server) and forwards
 * `compiler.defineServer` only to non-client Vite environments via the
 * `configEnvironment` hook.
 *
 * Ported from Next.js: test/e2e/define/define.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/define/define.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from "vite-plus/test";
import os from "node:os";
import fsp from "node:fs/promises";
import path from "node:path";
import { runWithPreviewBuildCredentials } from "../packages/vinext/src/build/preview-credentials.js";
import { serverDefinesWithBuildValues } from "./helpers.js";

// Standard `@types/...` for these Node built-ins live in the workspace, so
// the imports above are fully typed without explicit casts.

type VinextPlugin = {
  name: string;
  config?: (config: unknown, env: { command: string }) => unknown;
  configEnvironment?: (
    name: string,
    config: unknown,
    env: { command: string },
  ) => { define?: Record<string, string> } | null | void;
};

const PREVIEW_DEFINE_NAMES = [
  "process.env.__VINEXT_PREVIEW_MODE_ID",
  "process.env.__VINEXT_PREVIEW_MODE_SIGNING_KEY",
  "process.env.__VINEXT_PREVIEW_MODE_ENCRYPTION_KEY",
] as const;

function getPreviewDefines(define: Record<string, string> | undefined) {
  const previewDefines = Object.fromEntries(
    PREVIEW_DEFINE_NAMES.map((name) => [name, define?.[name]]),
  );
  expect(previewDefines).toEqual({
    "process.env.__VINEXT_PREVIEW_MODE_ID": expect.stringMatching(/^"[0-9a-f]{32}"$/),
    "process.env.__VINEXT_PREVIEW_MODE_SIGNING_KEY": expect.stringMatching(/^"[0-9a-f]{64}"$/),
    "process.env.__VINEXT_PREVIEW_MODE_ENCRYPTION_KEY": expect.stringMatching(/^"[0-9a-f]{64}"$/),
  });
  return previewDefines as Record<(typeof PREVIEW_DEFINE_NAMES)[number], string>;
}

async function setupTmpProject(nextConfigBody: string): Promise<string> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-compiler-define-"));
  const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
  await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");
  await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
  await fsp.writeFile(
    path.join(tmpDir, "pages", "index.tsx"),
    `export default function Home() { return <h1>Home</h1>; }`,
  );
  await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), nextConfigBody);
  return tmpDir;
}

describe("compiler.define forwarding to Vite", () => {
  it("merges `compiler.define` entries into the top-level Vite `define`", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext() as VinextPlugin[];
    const mainPlugin = plugins.find(
      (p) => p.name === "vinext:config" && typeof p.config === "function",
    );
    expect(mainPlugin).toBeDefined();

    const tmpDir = await setupTmpProject(
      `export default {
        compiler: {
          define: {
            MY_MAGIC_VARIABLE: "foobar",
            "process.env.MY_MAGIC_EXPR": "barbaz",
            MY_NUMBER_VARIABLE: 42,
            MY_BOOLEAN_VARIABLE: true,
          },
        },
      };`,
    );

    try {
      const result = (await mainPlugin!.config!(
        { root: tmpDir, build: {}, plugins: [], optimizeDeps: {} },
        { command: "build" },
      )) as { define?: Record<string, string> };

      expect(result.define).toBeDefined();
      expect(result.define!.MY_MAGIC_VARIABLE).toBe('"foobar"');
      expect(result.define!["process.env.MY_MAGIC_EXPR"]).toBe('"barbaz"');
      expect(result.define!.MY_NUMBER_VARIABLE).toBe("42");
      expect(result.define!.MY_BOOLEAN_VARIABLE).toBe("true");
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("does NOT merge `compiler.defineServer` into the top-level Vite `define`", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext() as VinextPlugin[];
    const mainPlugin = plugins.find(
      (p) => p.name === "vinext:config" && typeof p.config === "function",
    );
    expect(mainPlugin).toBeDefined();

    const tmpDir = await setupTmpProject(
      `export default {
        compiler: {
          defineServer: { MY_SERVER_VARIABLE: "server" },
        },
      };`,
    );

    try {
      const result = (await mainPlugin!.config!(
        { root: tmpDir, build: {}, plugins: [], optimizeDeps: {} },
        { command: "build" },
      )) as { define?: Record<string, string> };

      // Server-only defines must not leak into the global Vite define;
      // they're layered in per-environment instead.
      expect(result.define?.MY_SERVER_VARIABLE).toBeUndefined();
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("applies `compiler.defineServer` to non-client environments via configEnvironment", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext() as VinextPlugin[];
    const mainPlugin = plugins.find(
      (p) => p.name === "vinext:config" && typeof p.config === "function",
    );
    const serverDefinePlugin = serverDefinesWithBuildValues(plugins);
    expect(mainPlugin).toBeDefined();
    expect(serverDefinePlugin).toBeDefined();

    const tmpDir = await setupTmpProject(
      `export default {
        compiler: {
          define: { CLIENT_SAFE: "shared" },
          defineServer: {
            MY_SERVER_VARIABLE: "server",
            "process.env.MY_MAGIC_SERVER_EXPR": "serverbarbaz",
          },
        },
      };`,
    );

    try {
      // `config` must run first so the plugin reads nextConfig.
      await mainPlugin!.config!(
        { root: tmpDir, build: {}, plugins: [], optimizeDeps: {} },
        { command: "build" },
      );

      const rscResult = serverDefinePlugin!.configEnvironment!("rsc", {}, { command: "build" });
      const ssrResult = serverDefinePlugin!.configEnvironment!("ssr", {}, { command: "build" });
      const clientResult = serverDefinePlugin!.configEnvironment!(
        "client",
        {},
        { command: "build" },
      );

      // NEXT_RUNTIME is always injected for server environments in addition to
      // user-configured defineServer entries.
      const previewDefines = getPreviewDefines(rscResult?.define);
      expect(rscResult?.define).toEqual({
        MY_SERVER_VARIABLE: '"server"',
        "process.env.MY_MAGIC_SERVER_EXPR": '"serverbarbaz"',
        "process.env.NEXT_PHASE": "globalThis.__VINEXT_NEXT_PHASE",
        "process.env.NEXT_RUNTIME": '"nodejs"',
        "process.env.__VINEXT_DEV_SERVER_ENVIRONMENT": "undefined",
        "process.env.__VINEXT_USE_CACHE_TIMEOUT": '"54"',
        "process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT": '"60"',
        "process.env.__VINEXT_BUILD_ID": expect.stringMatching(/^"[0-9a-f-]{36}"$/),
        "process.env.__VINEXT_RSC_BUILD_IDENTITY": expect.stringMatching(/^"[0-9a-f]{32}"$/),
        "process.env.__VINEXT_RSC_COMPATIBILITY_ID": expect.stringMatching(/^"[0-9a-f-]{36}"$/),
        "process.env.__VINEXT_DRAFT_MODE_SECRET":
          previewDefines["process.env.__VINEXT_PREVIEW_MODE_ID"],
        "process.env.__VINEXT_PRERENDER_SECRET": expect.stringMatching(/^".+"$/),
        ...previewDefines,
      });
      expect(ssrResult?.define).toEqual({
        MY_SERVER_VARIABLE: '"server"',
        "process.env.MY_MAGIC_SERVER_EXPR": '"serverbarbaz"',
        "process.env.NEXT_PHASE": "globalThis.__VINEXT_NEXT_PHASE",
        "process.env.NEXT_RUNTIME": '"nodejs"',
        "process.env.__VINEXT_DEV_SERVER_ENVIRONMENT": "undefined",
        "process.env.__VINEXT_USE_CACHE_TIMEOUT": '"54"',
        "process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT": '"60"',
        "process.env.__VINEXT_BUILD_ID": expect.stringMatching(/^"[0-9a-f-]{36}"$/),
        "process.env.__VINEXT_RSC_BUILD_IDENTITY": expect.stringMatching(/^"[0-9a-f]{32}"$/),
        "process.env.__VINEXT_RSC_COMPATIBILITY_ID": expect.stringMatching(/^"[0-9a-f-]{36}"$/),
        "process.env.__VINEXT_DRAFT_MODE_SECRET":
          previewDefines["process.env.__VINEXT_PREVIEW_MODE_ID"],
        "process.env.__VINEXT_PRERENDER_SECRET": expect.stringMatching(/^".+"$/),
        ...previewDefines,
      });
      // Client environment must never receive server-only defines.
      expect(clientResult).toBeNull();
      // Neither may a custom-named environment that Vite consumes as a client.
      expect(
        serverDefinePlugin!.configEnvironment!(
          "custom-client",
          { consumer: "client" },
          { command: "build" },
        ),
      ).toBeNull();
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  // Mirrors Next.js: packages/next/src/build/define-env.ts (NEXT_RUNTIME define)
  it("injects `process.env.NEXT_RUNTIME` = 'nodejs' for server envs and '' for client", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext() as VinextPlugin[];
    const mainPlugin = plugins.find(
      (p) => p.name === "vinext:config" && typeof p.config === "function",
    );
    const serverDefinePlugin = serverDefinesWithBuildValues(plugins);
    expect(mainPlugin).toBeDefined();
    expect(serverDefinePlugin).toBeDefined();

    // Suppress revalidate secret so it doesn't appear in the define output.
    const prev = process.env.__VINEXT_SHARED_REVALIDATE_SECRET;
    delete process.env.__VINEXT_SHARED_REVALIDATE_SECRET;

    const tmpDir = await setupTmpProject(`export default {};`);
    try {
      const configResult = (await mainPlugin!.config!(
        { root: tmpDir, build: {}, plugins: [], optimizeDeps: {} },
        { command: "build" },
      )) as { define?: Record<string, string> };

      // Top-level define (applies to all environments including client) must
      // set NEXT_RUNTIME to '' — matching Next.js's client-bundle value.
      expect(configResult.define?.["process.env.NEXT_RUNTIME"]).toBe('""');

      // Server environments must override NEXT_RUNTIME to 'nodejs'.
      for (const env of ["rsc", "ssr"]) {
        const result = serverDefinePlugin!.configEnvironment!(env, {}, { command: "build" });
        expect(result?.define?.["process.env.NEXT_RUNTIME"]).toBe('"nodejs"');
      }

      // Client environment returns null — it receives the top-level '' value
      // and must never receive the server-only 'nodejs' override.
      const clientResult = serverDefinePlugin!.configEnvironment!(
        "client",
        {},
        { command: "build" },
      );
      expect(clientResult).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.__VINEXT_SHARED_REVALIDATE_SECRET;
      else process.env.__VINEXT_SHARED_REVALIDATE_SECRET = prev;
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  // Mirrors Next.js: packages/next/src/build/define-env.ts
  // (`process.env.__NEXT_NO_MIDDLEWARE_URL_NORMALIZE`: config.skipProxyUrlNormalize,
  // in the define map every compiler gets, checked for `compiler.define` collisions)
  it("defines `__NEXT_NO_MIDDLEWARE_URL_NORMALIZE` from `skipProxyUrlNormalize` for every env", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const root = path.resolve(import.meta.dirname, "fixtures/css-media-query-pages");
    for (const skipProxyUrlNormalize of [false, true]) {
      const plugins = vinext({ nextConfig: { skipProxyUrlNormalize } }) as VinextPlugin[];
      const mainPlugin = plugins.find(
        (p) => p.name === "vinext:config" && typeof p.config === "function",
      );
      const configResult = (await mainPlugin!.config!(
        { root, build: {}, plugins: [], optimizeDeps: {} },
        { command: "build" },
      )) as { define?: Record<string, string> };
      expect(configResult.define?.["process.env.__NEXT_NO_MIDDLEWARE_URL_NORMALIZE"]).toBe(
        String(skipProxyUrlNormalize),
      );
      // Server environments inherit the top-level value rather than override it.
      const serverDefinePlugin = serverDefinesWithBuildValues(plugins);
      for (const env of ["rsc", "ssr"]) {
        const result = serverDefinePlugin.configEnvironment!(env, {}, { command: "build" });
        expect(result?.define).not.toHaveProperty("process.env.__NEXT_NO_MIDDLEWARE_URL_NORMALIZE");
      }
    }
  }, 15000);

  it("throws when `compiler.define` sets `__NEXT_NO_MIDDLEWARE_URL_NORMALIZE`", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const root = path.resolve(import.meta.dirname, "fixtures/css-media-query-pages");
    const plugins = vinext({
      nextConfig: {
        compiler: { define: { "process.env.__NEXT_NO_MIDDLEWARE_URL_NORMALIZE": "true" } },
      },
    }) as VinextPlugin[];
    const mainPlugin = plugins.find(
      (p) => p.name === "vinext:config" && typeof p.config === "function",
    );
    await expect(
      mainPlugin!.config!({ root, build: {}, plugins: [], optimizeDeps: {} }, { command: "build" }),
    ).rejects.toThrow(/compiler\.define.*__NEXT_NO_MIDDLEWARE_URL_NORMALIZE/);
  }, 15000);

  // Mirrors Next.js: packages/next/src/build/define-env.ts (collision check)
  it("throws when `compiler.define` collides with a vinext built-in", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext() as VinextPlugin[];
    const mainPlugin = plugins.find(
      (p) => p.name === "vinext:config" && typeof p.config === "function",
    );
    expect(mainPlugin).toBeDefined();

    const tmpDir = await setupTmpProject(
      `export default {
        compiler: {
          define: { "process.env.NODE_ENV": "evil" },
        },
      };`,
    );

    try {
      await expect(
        mainPlugin!.config!(
          { root: tmpDir, build: {}, plugins: [], optimizeDeps: {} },
          { command: "build" },
        ),
      ).rejects.toThrow(/compiler\.define.*process\.env\.NODE_ENV/);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("rejects environment-scoped process.browser compiler overrides", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;

    for (const option of ["define", "defineServer"] as const) {
      const plugins = vinext() as VinextPlugin[];
      const mainPlugin = plugins.find(
        (p) => p.name === "vinext:config" && typeof p.config === "function",
      );
      const tmpDir = await setupTmpProject(
        `export default { compiler: { ${option}: { "process.browser": "override" } } };`,
      );

      try {
        await expect(
          mainPlugin!.config!(
            { root: tmpDir, build: {}, plugins: [], optimizeDeps: {} },
            { command: "build" },
          ),
        ).rejects.toThrow(new RegExp(`compiler\\.${option}.*process\\.browser`));
      } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }, 15000);

  it("throws when a compiler define collides with a server-only per-build value", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const fixtureDir = path.resolve(
      import.meta.dirname,
      "fixtures/compiler-define-build-value-collisions",
    );
    for (const [fixture, option, key] of [
      ["define", "define", "process.env.__VINEXT_DRAFT_MODE_SECRET"],
      ["define-server", "defineServer", "process.env.__VINEXT_PRERENDER_SECRET"],
      [
        "define-static-page-generation-timeout",
        "define",
        "process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT",
      ],
      ["define-server-use-cache-timeout", "defineServer", "process.env.__VINEXT_USE_CACHE_TIMEOUT"],
      [
        "define-server-dev-server-environment",
        "defineServer",
        "process.env.__VINEXT_DEV_SERVER_ENVIRONMENT",
      ],
    ] as const) {
      const plugins = vinext() as VinextPlugin[];
      const mainPlugin = plugins.find(
        (p) => p.name === "vinext:config" && typeof p.config === "function",
      );
      await expect(
        mainPlugin!.config!(
          {
            root: path.join(fixtureDir, fixture),
            build: {},
            plugins: [],
            optimizeDeps: {},
          },
          { command: "build" },
        ),
      ).rejects.toThrow(
        `The \`compiler.${option}\` option is configured to replace the \`${key}\``,
      );
    }
  }, 15000);

  it("throws when `compiler.defineServer` collides with `compiler.define` or a built-in", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext() as VinextPlugin[];
    const mainPlugin = plugins.find(
      (p) => p.name === "vinext:config" && typeof p.config === "function",
    );
    expect(mainPlugin).toBeDefined();

    const tmpDir = await setupTmpProject(
      `export default {
        compiler: {
          define: { SHARED: "client" },
          defineServer: { SHARED: "server" },
        },
      };`,
    );

    try {
      await expect(
        mainPlugin!.config!(
          { root: tmpDir, build: {}, plugins: [], optimizeDeps: {} },
          { command: "build" },
        ),
      ).rejects.toThrow(/compiler\.defineServer.*SHARED/);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("still injects NEXT_RUNTIME for server environments even when `defineServer` is not configured", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext() as VinextPlugin[];
    const mainPlugin = plugins.find(
      (p) => p.name === "vinext:config" && typeof p.config === "function",
    );
    const serverDefinePlugin = serverDefinesWithBuildValues(plugins);
    expect(mainPlugin).toBeDefined();
    expect(serverDefinePlugin).toBeDefined();

    // Explicitly clear the build-time revalidate secret env var so the hook has
    // no user `defineServer` entries AND no baked revalidate-secret define —
    // only the built-in NEXT_RUNTIME define is present.
    const prev = process.env.__VINEXT_SHARED_REVALIDATE_SECRET;
    delete process.env.__VINEXT_SHARED_REVALIDATE_SECRET;

    const tmpDir = await setupTmpProject(`export default {};`);
    try {
      await mainPlugin!.config!(
        { root: tmpDir, build: {}, plugins: [], optimizeDeps: {} },
        { command: "build" },
      );
      const rscResult = serverDefinePlugin!.configEnvironment!("rsc", {}, { command: "build" });
      // NEXT_RUNTIME is always injected for server environments, so the hook
      // always returns a define object (never null) even without user defineServer.
      expect(rscResult).not.toBeNull();
      expect(rscResult?.define?.["process.env.NEXT_RUNTIME"]).toBe('"nodejs"');
      expect(Object.keys(rscResult!.define!)).toEqual([
        "process.env.NEXT_RUNTIME",
        "process.env.NEXT_PHASE",
        "process.env.__VINEXT_DEV_SERVER_ENVIRONMENT",
        "process.env.__VINEXT_USE_CACHE_TIMEOUT",
        "process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT",
        "process.env.__VINEXT_BUILD_ID",
        "process.env.__VINEXT_RSC_COMPATIBILITY_ID",
        "process.env.__VINEXT_RSC_BUILD_IDENTITY",
        "process.env.__VINEXT_DRAFT_MODE_SECRET",
        "process.env.__VINEXT_PRERENDER_SECRET",
        ...PREVIEW_DEFINE_NAMES,
      ]);
      getPreviewDefines(rscResult?.define);
      // The dev server names each environment; builds pin it to `undefined`.
      expect(rscResult?.define?.["process.env.__VINEXT_DEV_SERVER_ENVIRONMENT"]).toBe("undefined");
      for (const name of ["rsc", "ssr"]) {
        const devResult = serverDefinePlugin!.configEnvironment!(name, {}, { command: "serve" });
        expect(devResult?.define?.["process.env.__VINEXT_DEV_SERVER_ENVIRONMENT"]).toBe(
          JSON.stringify(name),
        );
      }
    } finally {
      if (prev === undefined) delete process.env.__VINEXT_SHARED_REVALIDATE_SECRET;
      else process.env.__VINEXT_SHARED_REVALIDATE_SECRET = prev;
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);
});

describe("build-time revalidate secret define (security: server-only)", () => {
  // The on-demand ISR revalidation secret is baked into server bundles via a
  // SERVER-ONLY define so all Workers isolates share it. The whole security
  // model depends on it NEVER reaching the client bundle — a leak would ship the
  // secret to every browser and re-open the cache-stampede/DoS vector that the
  // equality check exists to prevent. These tests pin that invariant.
  const TEST_SECRET = "a".repeat(64);
  let prevSecret: string | undefined;

  beforeEach(() => {
    prevSecret = process.env.__VINEXT_SHARED_REVALIDATE_SECRET;
    process.env.__VINEXT_SHARED_REVALIDATE_SECRET = TEST_SECRET;
  });

  afterEach(() => {
    if (prevSecret === undefined) delete process.env.__VINEXT_SHARED_REVALIDATE_SECRET;
    else process.env.__VINEXT_SHARED_REVALIDATE_SECRET = prevSecret;
  });

  async function getServerDefinePlugin(): Promise<VinextPlugin> {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext() as VinextPlugin[];
    const mainPlugin = plugins.find(
      (p) => p.name === "vinext:config" && typeof p.config === "function",
    );
    const serverDefinePlugin = serverDefinesWithBuildValues(plugins);
    expect(mainPlugin).toBeDefined();
    expect(serverDefinePlugin).toBeDefined();
    const tmpDir = await setupTmpProject(`export default {};`);
    try {
      // `config` must run first so the plugin reads nextConfig.
      await mainPlugin!.config!(
        { root: tmpDir, build: {}, plugins: [], optimizeDeps: {} },
        { command: "build" },
      );
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
    return serverDefinePlugin!;
  }

  it("bakes the secret into server environments (rsc, ssr)", async () => {
    const serverDefinePlugin = await getServerDefinePlugin();
    for (const env of ["rsc", "ssr"]) {
      const result = serverDefinePlugin.configEnvironment!(env, {}, { command: "build" });
      expect(result?.define?.["process.env.__VINEXT_REVALIDATE_SECRET"]).toBe(
        JSON.stringify(TEST_SECRET),
      );
    }
  }, 15000);

  it("NEVER bakes the secret into the client environment", async () => {
    const serverDefinePlugin = await getServerDefinePlugin();
    const clientResult = serverDefinePlugin.configEnvironment!("client", {}, { command: "build" });
    // The client env returns null outright — no define object at all — so the
    // secret cannot reach the browser bundle. Assert both the null return and
    // (defensively) the absence of the key in any returned define.
    expect(clientResult).toBeNull();
    expect(clientResult?.define?.["process.env.__VINEXT_REVALIDATE_SECRET"]).toBeUndefined();
  }, 15000);
});

describe("build-time preview credentials (security: separated and server-only)", () => {
  async function getServerDefinePlugin(): Promise<VinextPlugin> {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext() as VinextPlugin[];
    const mainPlugin = plugins.find(
      (plugin) => plugin.name === "vinext:config" && typeof plugin.config === "function",
    );
    const serverDefinePlugin = serverDefinesWithBuildValues(plugins);
    const tmpDir = await setupTmpProject(`export default {};`);
    try {
      await mainPlugin!.config!(
        { root: tmpDir, build: {}, plugins: [], optimizeDeps: {} },
        { command: "build" },
      );
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
    return serverDefinePlugin!;
  }

  it("bakes three independent preview values into server environments", async () => {
    const plugin = await getServerDefinePlugin();
    const result = plugin.configEnvironment!("ssr", {}, { command: "build" });
    const previewDefines = getPreviewDefines(result?.define);
    expect(new Set(Object.values(previewDefines)).size).toBe(3);
  }, 15000);

  it("never exposes preview credentials to the client environment", async () => {
    const plugin = await getServerDefinePlugin();
    const result = plugin.configEnvironment!("client", {}, { command: "build" });
    expect(result).toBeNull();
    for (const key of PREVIEW_DEFINE_NAMES) {
      expect(result?.define?.[key]).toBeUndefined();
    }
  }, 15000);

  it("shares credentials within one build and rotates independent builds", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const tmpDir = await setupTmpProject(`export default {};`);
    const createBuild = () => {
      const plugins = vinext() as VinextPlugin[];
      const config = plugins.find(
        (plugin) => plugin.name === "vinext:config" && typeof plugin.config === "function",
      );
      const define = serverDefinesWithBuildValues(plugins);
      return async () => {
        await config!.config!(
          { root: tmpDir, build: {}, plugins: [], optimizeDeps: {} },
          { command: "build" },
        );
        return getPreviewDefines(
          define!.configEnvironment!("ssr", {}, { command: "build" })?.define,
        );
      };
    };
    try {
      const configureFirst = createBuild();
      const configureSecond = createBuild();
      const [sharedFirst, sharedSecond] = await runWithPreviewBuildCredentials(async () =>
        Promise.all([configureFirst(), configureSecond()]),
      );
      expect(sharedSecond).toEqual(sharedFirst);

      const configureIndependently = createBuild();
      const independentFirst = await configureIndependently();
      const independentSecond = await configureIndependently();
      expect(independentFirst).not.toEqual(sharedFirst);
      expect(independentSecond).not.toEqual(independentFirst);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);
});
