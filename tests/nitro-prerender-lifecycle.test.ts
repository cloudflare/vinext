import path from "node:path";
import type { ViteBuilder } from "vite";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BuildLifecycleContext } from "../packages/vinext/src/build/lifecycle.js";

const runPrerender = vi.fn(async (_options: unknown) => ({ routes: [] }) as unknown);
const emitPrerenderPathManifest = vi.fn(async () => null);
const printBuildReport = vi.fn(async (_options: unknown) => {});

vi.mock("../packages/vinext/src/build/run-prerender.js", () => ({
  runPrerender: (options: unknown) => runPrerender(options),
}));

vi.mock("../packages/vinext/src/build/prerender-paths.js", () => ({
  emitPrerenderPathManifest: () => emitPrerenderPathManifest(),
}));

vi.mock("../packages/vinext/src/build/report.js", () => ({
  printBuildReport: (options: unknown) => printBuildReport(options),
}));

const { createBuildLifecyclePlugins } = await import("../packages/vinext/src/build/lifecycle.js");

// #3431: Nitro packages the server output in its own `nitro` environment,
// after the client, RSC and SSR builds and before Vite's `buildApp` post hooks
// run. `next build` runs static generation before its output is final, so the
// prerender phase runs as the `nitro` build starts, from the services Vite just
// wrote, and its files can ship inside `.output/server`. The finalize step
// then reuses that result instead of prerendering a second time.

const root = path.resolve("/project");

type HookContext = {
  environment: {
    name: string;
    mode: string;
    getTopLevelConfig: () => unknown;
  };
};

function setup(options: { deferPostBuild?: boolean } = {}) {
  const context = {
    root,
    nextConfig: { output: undefined, pageExtensions: ["tsx"] },
    prerenderConfig: { routes: "*" },
  } as unknown as BuildLifecycleContext;
  const onHostPrerendered = vi.fn();
  const plugins = createBuildLifecyclePlugins({
    createContext: () => context,
    // The lifecycle sets the context's deferPostBuild from this option.
    shouldDeferPostBuild: () => options.deferPostBuild === true,
    isEnabled: () => true,
    shouldPrepare: () => false,
    shouldBuildPlainPages: () => false,
    prerenderBeforeEnvironment: () => "nitro",
    onHostPrerendered,
  });
  const hostPlugin = plugins.find(
    (plugin) => plugin.name === "vinext:build-lifecycle-host-prerender",
  );
  const buildStart = hostPlugin?.buildStart as {
    handler: (this: HookContext) => Promise<void>;
  };
  const finalize = plugins.find((plugin) => plugin.name === "vinext:build-lifecycle-finalize")
    ?.buildApp as { handler: (builder: ViteBuilder) => Promise<void> };

  const topLevelConfig = {
    publicDir: path.join(root, "public"),
    environments: {
      rsc: { build: { outDir: path.join(root, ".nitro/vite/services/rsc") } },
      ssr: { build: { outDir: path.join(root, ".nitro/vite/services/ssr") } },
      client: { build: { outDir: path.join(root, ".output/public") } },
    },
  };
  const startBuild = (name: string) =>
    buildStart.handler.call({
      environment: { name, mode: "build", getTopLevelConfig: () => topLevelConfig },
    });
  const finish = () => finalize.handler({ environments: {} } as unknown as ViteBuilder);

  return { startBuild, finish, onHostPrerendered };
}

beforeEach(() => {
  runPrerender.mockClear();
  emitPrerenderPathManifest.mockClear();
  printBuildReport.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("prerendering before Nitro packages the server", () => {
  it("prerenders once, as the nitro build starts, from the services and client Nitro builds", async () => {
    const { startBuild, finish, onHostPrerendered } = setup();

    await startBuild("rsc");
    await startBuild("ssr");
    expect(runPrerender).not.toHaveBeenCalled();

    await startBuild("nitro");
    expect(runPrerender).toHaveBeenCalledTimes(1);
    expect(runPrerender.mock.calls[0][0]).toMatchObject({
      root,
      publicDir: path.join(root, "public"),
      routeRootConfig: {
        rscOutDir: path.join(root, ".nitro/vite/services/rsc"),
        ssrOutDir: path.join(root, ".nitro/vite/services/ssr"),
        clientOutDir: path.join(root, ".output/public"),
      },
    });
    expect(onHostPrerendered).toHaveBeenCalledWith(path.join(root, "dist", "server"));

    await finish();
    expect(runPrerender).toHaveBeenCalledTimes(1);
    expect(printBuildReport.mock.calls[0][0]).toMatchObject({ prerenderResult: { routes: [] } });
  });

  it("does not report a manifest directory when nothing was prerendered", async () => {
    runPrerender.mockImplementationOnce(async () => null);
    const { startBuild, finish, onHostPrerendered } = setup();

    await startBuild("nitro");
    await finish();

    expect(runPrerender).toHaveBeenCalledTimes(1);
    expect(onHostPrerendered).not.toHaveBeenCalled();
  });

  it("leaves a deferred build's prerender to the caller", async () => {
    const { startBuild, onHostPrerendered } = setup({ deferPostBuild: true });

    await startBuild("nitro");

    expect(runPrerender).not.toHaveBeenCalled();
    expect(onHostPrerendered).not.toHaveBeenCalled();
  });

  it("prerenders in the finalize step when the next build has no host step", async () => {
    const { startBuild, finish } = setup();

    await startBuild("nitro");
    await finish();
    // The host result is used once: a second build in the same process
    // (watch mode, a programmatic rebuild) prerenders again.
    await finish();

    expect(runPrerender).toHaveBeenCalledTimes(2);
  });
});
