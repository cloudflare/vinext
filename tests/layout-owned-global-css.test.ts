import path from "node:path";
import { toSlash } from "pathslash";
import type { Plugin } from "vite";
import { describe, expect, it } from "vite-plus/test";
import { createLayoutOwnedGlobalCssPlugin as createVitePlugin } from "../packages/vinext/src/plugins/layout-owned-global-css.js";

type TestedHook =
  | "buildEnd"
  | "buildStart"
  | "load"
  | "moduleParsed"
  | "resolveDynamicImport"
  | "resolveId";
type LooseHook = (this: never, ...args: unknown[]) => unknown;
type TestPlugin = Omit<Plugin, TestedHook> & {
  [Hook in TestedHook]?: LooseHook | { handler: LooseHook };
};

// Vite's hook signatures require options the plugin never reads (import
// attributes, raw importer ids, ...), so the tests call the hooks through
// loosely typed signatures with only the arguments the plugin uses.
function createLayoutOwnedGlobalCssPlugin(
  ...args: Parameters<typeof createVitePlugin>
): TestPlugin {
  return createVitePlugin(...args) as TestPlugin;
}

const FIXTURES_DIR = path.resolve(import.meta.dirname, "fixtures/layout-owned-global-css");

// Returns a path builder rooted at a checked-in fixture case. The plugin works
// in pathslash space, so paths handed to it and compared against what it
// reports use forward slashes on every platform.
function fixtureCase(caseName: string): (...segments: string[]) => string {
  return (...segments) => toSlash(path.join(FIXTURES_DIR, caseName, ...segments));
}

function createContext(
  environmentName: string,
  resolvedIds:
    | Record<string, string | { id: string; external?: boolean }>
    | string
    | ((source: string, importer?: string) => string | { id: string; external?: boolean } | null),
) {
  return {
    environment: { name: environmentName },
    async resolve(source: string, importer?: string) {
      const resolved =
        typeof resolvedIds === "function"
          ? resolvedIds(source, importer)
          : typeof resolvedIds === "string"
            ? resolvedIds
            : resolvedIds[source];
      if (!resolved) return null;
      return typeof resolved === "string" ? { id: resolved } : resolved;
    },
  };
}

type TestContext = ReturnType<typeof createContext>;

/**
 * An RSC-build import as Rolldown reports it: the importer's `moduleParsed`
 * with the id the import resolved to, then `buildEnd`, where an external
 * module (no code) is scanned.
 */
async function rscImport(
  plugin: ReturnType<typeof createLayoutOwnedGlobalCssPlugin>,
  context: TestContext,
  source: string,
  importer: string,
  options: { dynamic?: boolean } = {},
): Promise<void> {
  const resolved = await context.resolve(source, importer);
  if (!resolved) return;
  const rolldownContext = {
    ...context,
    getModuleInfo: (id: string) => (id === resolved.id && resolved.external ? null : { code: "" }),
  };
  const moduleParsed =
    typeof plugin.moduleParsed === "object" ? plugin.moduleParsed.handler : plugin.moduleParsed;
  const buildEnd = typeof plugin.buildEnd === "object" ? plugin.buildEnd.handler : plugin.buildEnd;
  await moduleParsed!.call(rolldownContext as never, {
    id: importer,
    importedIds: options.dynamic ? [] : [resolved.id],
    dynamicallyImportedIds: options.dynamic ? [resolved.id] : [],
  });
  await buildEnd!.call(rolldownContext as never);
}

/**
 * Records that `importer` imports `moduleId` in the RSC graph, as a layout
 * rendering a client component does. A module with no known consumer keeps
 * its CSS.
 */
async function rscConsumer(
  plugin: ReturnType<typeof createLayoutOwnedGlobalCssPlugin>,
  moduleId: string,
  importer: string,
  options: { dynamic?: boolean } = {},
): Promise<void> {
  await rscImport(plugin, createContext("rsc", moduleId) as never, moduleId, importer, options);
}

async function runClientBuildStart(
  plugin: ReturnType<typeof createLayoutOwnedGlobalCssPlugin>,
  resolvedIds: Parameters<typeof createContext>[1],
): Promise<void> {
  const buildStart =
    typeof plugin.buildStart === "object" ? plugin.buildStart.handler : plugin.buildStart;
  await buildStart?.call(createContext("client", resolvedIds) as never, {} as never);
}

async function runPagesServerDiscovery(
  plugin: ReturnType<typeof createLayoutOwnedGlobalCssPlugin>,
  resolvedIds: Parameters<typeof createContext>[1],
  environmentName = "ssr",
): Promise<void> {
  const buildStart =
    typeof plugin.buildStart === "object" ? plugin.buildStart.handler : plugin.buildStart;
  await buildStart?.call(createContext(environmentName, resolvedIds) as never, {} as never);
}

describe("layout-owned global CSS", () => {
  it("deduplicates pure App Router CSS after client build start", async () => {
    const appDir = path.resolve("/app");
    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    const buildStart =
      typeof plugin.buildStart === "object" ? plugin.buildStart.handler : plugin.buildStart;
    const stylesheet = path.join(appDir, "dashboard", "global.css");
    const layout = path.join(appDir, "dashboard", "layout.tsx");
    const descendant = path.join(appDir, "dashboard", "widget.tsx");

    await rscImport(plugin, createContext("rsc", stylesheet) as never, "./global.css", layout);
    await rscConsumer(plugin, descendant, layout);
    await buildStart?.call(createContext("client", stylesheet) as never, {} as never);

    const clientResolution = await resolveId!.call(
      createContext("client", stylesheet) as never,
      "./global.css",
      descendant,
      { isEntry: false },
    );
    expect(typeof clientResolution).toBe("string");
    if (typeof clientResolution !== "string") {
      throw new TypeError("Expected the client CSS resolution to be a virtual module ID");
    }
    expect(clientResolution.startsWith("\0vinext:layout-owned-global-css/")).toBe(true);

    const load = typeof plugin.load === "object" ? plugin.load.handler : plugin.load;
    expect(load!.call({} as never, clientResolution)).toBe("");
  });

  it("records the RSC graph without resolving its imports a second time", async () => {
    const appDir = path.resolve("/app");
    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    const resolveDynamicImport =
      typeof plugin.resolveDynamicImport === "object"
        ? plugin.resolveDynamicImport.handler
        : plugin.resolveDynamicImport;
    const layout = path.join(appDir, "dashboard", "layout.tsx");
    let resolveCalls = 0;
    const context = {
      environment: { name: "rsc" },
      async resolve() {
        resolveCalls++;
        return null;
      },
    };

    await expect(
      resolveId!.call(context as never, "./global.css", layout, { isEntry: false }),
    ).resolves.toBeNull();
    await expect(
      resolveDynamicImport!.call(context as never, "./lazy", layout),
    ).resolves.toBeNull();
    expect(resolveCalls).toBe(0);
  });

  it("deduplicates descendant client imports without affecting siblings or CSS Modules", async () => {
    const appDir = path.resolve("/app");
    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    expect(resolveId).toBeTypeOf("function");

    const stylesheet = path.join(appDir, "dashboard", "global.css");
    const layout = path.join(appDir, "dashboard", "layout.tsx");
    const descendant = path.join(appDir, "dashboard", "widget.tsx");
    const sibling = path.join(appDir, "marketing", "widget.tsx");

    await rscImport(plugin, createContext("rsc", stylesheet) as never, "./global.css", layout);
    await rscConsumer(plugin, descendant, layout);

    const dedupedId = await resolveId!.call(
      createContext("client", stylesheet) as never,
      "./global.css",
      descendant,
      { isEntry: false },
    );
    expect(typeof dedupedId).toBe("string");
    if (typeof dedupedId !== "string") throw new Error("Expected a virtual stylesheet id");
    expect(dedupedId.slice(1)).toMatch(/^vinext:layout-owned-global-css\/[a-f0-9]{16}\.css$/);
    expect(dedupedId.charCodeAt(0)).toBe(0);

    await expect(
      resolveId!.call(
        createContext("client", stylesheet) as never,
        "../dashboard/global.css",
        sibling,
        { isEntry: false },
      ),
    ).resolves.toBeNull();

    const moduleStylesheet = path.join(appDir, "dashboard", "widget.module.css");
    await expect(
      resolveId!.call(
        createContext("client", moduleStylesheet) as never,
        "./widget.module.css",
        descendant,
        { isEntry: false },
      ),
    ).resolves.toBeNull();
  });

  it("tracks indirect layout and template imports without conflating CSS queries", async () => {
    const appDir = path.resolve("/app");
    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    expect(resolveId).toBeTypeOf("function");

    const layout = path.join(appDir, "dashboard", "layout.tsx");
    const helper = path.join(appDir, "dashboard", "shared.tsx");
    const stylesheet = path.join(appDir, "dashboard", "global.css");
    const template = path.join(appDir, "account", "template.tsx");
    const templateStylesheet = path.join(appDir, "account", "template.css");

    await rscImport(
      plugin,
      createContext("rsc", { "./global.css": stylesheet }) as never,
      "./global.css",
      helper,
    );
    await rscImport(
      plugin,
      createContext("rsc", { "./shared": helper }) as never,
      "./shared",
      layout,
    );
    await rscImport(
      plugin,
      createContext("rsc", { "./template.css": templateStylesheet }) as never,
      "./template.css",
      template,
    );
    await rscImport(
      plugin,
      createContext("rsc", { "./global.css?inline": `${stylesheet}?inline` }) as never,
      "./global.css?inline",
      layout,
    );
    await rscConsumer(plugin, path.join(appDir, "dashboard", "lazy.tsx"), layout);
    await rscConsumer(plugin, path.join(appDir, "dashboard", "inline.ts"), layout);
    await rscConsumer(plugin, path.join(appDir, "account", "lazy.tsx"), template);

    await expect(
      resolveId!.call(
        createContext("client", { "./global.css": stylesheet }) as never,
        "./global.css",
        path.join(appDir, "dashboard", "lazy.tsx"),
        { isEntry: false },
      ),
    ).resolves.toSatisfy(
      (id: unknown) =>
        typeof id === "string" &&
        id.charCodeAt(0) === 0 &&
        /^vinext:layout-owned-global-css\/[a-f0-9]{16}\.css$/.test(id.slice(1)),
    );
    await expect(
      resolveId!.call(
        createContext("client", { "./template.css": templateStylesheet }) as never,
        "./template.css",
        path.join(appDir, "account", "lazy.tsx"),
        { isEntry: false },
      ),
    ).resolves.toSatisfy(
      (id: unknown) =>
        typeof id === "string" &&
        id.charCodeAt(0) === 0 &&
        /^vinext:layout-owned-global-css\/[a-f0-9]{16}\.css$/.test(id.slice(1)),
    );
    await expect(
      resolveId!.call(
        createContext("client", { "./global.css?inline": `${stylesheet}?inline` }) as never,
        "./global.css?inline",
        path.join(appDir, "dashboard", "inline.ts"),
        { isEntry: false },
      ),
    ).resolves.toBeNull();
  });

  it("honors configured multi-dot and MDX extensions for App layout and template owners", async () => {
    const appDir = path.resolve("/app");
    const plugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => null,
      { getPageExtensions: () => ["page.tsx", "mdx"] },
    );
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    expect(resolveId).toBeTypeOf("function");

    const layout = path.join(appDir, "dashboard", "layout.page.tsx");
    const layoutHelper = path.join(appDir, "dashboard", "shared.tsx");
    const layoutStylesheet = path.join(appDir, "dashboard", "global.css");
    const template = path.join(appDir, "account", "template.mdx");
    const templateStylesheet = path.join(appDir, "account", "template.css");

    await rscImport(
      plugin,
      createContext("rsc", { "./global.css": layoutStylesheet }) as never,
      "./global.css",
      layoutHelper,
    );
    await rscImport(
      plugin,
      createContext("rsc", { "./shared": layoutHelper }) as never,
      "./shared",
      layout,
    );
    await rscImport(
      plugin,
      createContext("rsc", { "./template.css": templateStylesheet }) as never,
      "./template.css",
      template,
    );
    await rscConsumer(plugin, path.join(appDir, "dashboard", "lazy.tsx"), layout);
    await rscConsumer(plugin, path.join(appDir, "account", "lazy.tsx"), template);

    await expect(
      resolveId!.call(
        createContext("client", layoutStylesheet) as never,
        "./global.css",
        path.join(appDir, "dashboard", "lazy.tsx"),
        { isEntry: false },
      ),
    ).resolves.toSatisfy(
      (id: unknown) => typeof id === "string" && id.startsWith("\0vinext:layout-owned-global-css/"),
    );
    await expect(
      resolveId!.call(
        createContext("client", templateStylesheet) as never,
        "./template.css",
        path.join(appDir, "account", "lazy.tsx"),
        { isEntry: false },
      ),
    ).resolves.toSatisfy(
      (id: unknown) => typeof id === "string" && id.startsWith("\0vinext:layout-owned-global-css/"),
    );

    const unconfiguredLayout = path.join(appDir, "legacy", "layout.tsx");
    const unconfiguredStylesheet = path.join(appDir, "legacy", "global.css");
    await rscImport(
      plugin,
      createContext("rsc", unconfiguredStylesheet) as never,
      "./global.css",
      unconfiguredLayout,
    );
    await rscConsumer(plugin, path.join(appDir, "legacy", "lazy.tsx"), unconfiguredLayout);
    await expect(
      resolveId!.call(
        createContext("client", unconfiguredStylesheet) as never,
        "./global.css",
        path.join(appDir, "legacy", "lazy.tsx"),
        { isEntry: false },
      ),
    ).resolves.toBeNull();
  });

  it("tracks shared modules outside app while preserving route ownership", async () => {
    const appDir = path.resolve("/project/app");
    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    expect(resolveId).toBeTypeOf("function");

    const dashboardLayout = path.join(appDir, "dashboard", "layout.tsx");
    const dashboardClient = path.resolve("/project/src/components/dashboard-client.tsx");
    const marketingClient = path.resolve("/project/src/components/marketing-client.tsx");
    const sharedStyles = path.resolve("/project/packages/design-system/global.css");

    await rscImport(
      plugin,
      createContext("rsc", { "@shared/dashboard-client": dashboardClient }) as never,
      "@shared/dashboard-client",
      dashboardLayout,
    );
    await rscImport(
      plugin,
      createContext("rsc", { "@design/global.css": sharedStyles }) as never,
      "@design/global.css",
      dashboardClient,
    );

    await expect(
      resolveId!.call(
        createContext("client", { "@design/global.css": sharedStyles }) as never,
        "@design/global.css",
        dashboardClient,
        { isEntry: false },
      ),
    ).resolves.toSatisfy(
      (id: unknown) =>
        typeof id === "string" &&
        id.charCodeAt(0) === 0 &&
        /^vinext:layout-owned-global-css\/[a-f0-9]{16}\.css$/.test(id.slice(1)),
    );
    await expect(
      resolveId!.call(
        createContext("client", { "@design/global.css": sharedStyles }) as never,
        "@design/global.css",
        marketingClient,
        { isEntry: false },
      ),
    ).resolves.toBeNull();
  });

  it("keeps CSS when the same shared module is consumed outside the owning layout", async () => {
    const appDir = path.resolve("/project/app");
    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    expect(resolveId).toBeTypeOf("function");

    const dashboardLayout = path.join(appDir, "dashboard", "layout.tsx");
    const marketingPage = path.join(appDir, "marketing", "page.tsx");
    const sharedClient = path.resolve("/project/src/components/shared-client.tsx");
    const sharedStyles = path.resolve("/project/src/components/shared.css");

    for (const importer of [dashboardLayout, marketingPage]) {
      await rscImport(
        plugin,
        createContext("rsc", { "@shared/client": sharedClient }) as never,
        "@shared/client",
        importer,
      );
    }
    await rscImport(
      plugin,
      createContext("rsc", { "./shared.css": sharedStyles }) as never,
      "./shared.css",
      sharedClient,
    );

    await expect(
      resolveId!.call(
        createContext("client", { "./shared.css": sharedStyles }) as never,
        "./shared.css",
        sharedClient,
        { isEntry: false },
      ),
    ).resolves.toBeNull();
  });

  it("deduplicates when every shared-module consumer inherits the same layout", async () => {
    const appDir = path.resolve("/project/app");
    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    expect(resolveId).toBeTypeOf("function");

    const layout = path.join(appDir, "page", "layout.tsx");
    const helper = path.join(appDir, "page", "shared-layout-styles.tsx");
    const inner = path.join(appDir, "page", "inner.tsx");
    const sharedClient = path.resolve("/project/src/components/shared-client.tsx");
    const sharedStyles = path.resolve("/project/src/components/shared.css");

    for (const [source, importer, resolved] of [
      ["./shared-layout-styles", layout, helper],
      ["./inner", layout, inner],
      ["@shared/client", helper, sharedClient],
      ["@shared/client", inner, sharedClient],
      ["./shared.css", sharedClient, sharedStyles],
    ] as const) {
      await rscImport(
        plugin,
        createContext("rsc", { [source]: resolved }) as never,
        source,
        importer,
      );
    }

    await expect(
      resolveId!.call(
        createContext("client", { "./shared.css": sharedStyles }) as never,
        "./shared.css",
        `${sharedClient}?v=client`,
        { isEntry: false },
      ),
    ).resolves.toSatisfy((id: unknown) => typeof id === "string" && id.charCodeAt(0) === 0);
  });

  it("traverses bounded external source packages for layout-owned CSS", async () => {
    const fixture = fixtureCase("traverses-bounded-external-source-packages-for-layout-owned-css");
    const appDir = fixture("app");
    const layout = fixture("app", "dashboard", "layout.tsx");
    const packageEntry = fixture("packages", "design-system", "index.js");
    const packageHelper = fixture("packages", "design-system", "helper.js");
    const packageStyles = fixture("packages", "design-system", "styles.css");

    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    expect(resolveId).toBeTypeOf("function");

    await rscImport(
      plugin,
      createContext("rsc", {
        "design-system": { id: packageEntry, external: true },
      }) as never,
      "design-system",
      layout,
    );

    await expect(
      resolveId!.call(
        createContext("client", { "./styles.css": packageStyles }) as never,
        "./styles.css",
        packageHelper,
        { isEntry: false },
      ),
    ).resolves.toSatisfy((id: unknown) => typeof id === "string" && id.charCodeAt(0) === 0);
  });

  it("keeps external package CSS when source scanning fails", async () => {
    // packages/design-system/index.js is intentionally unparsable.
    const fixture = fixtureCase("keeps-external-package-css-when-source-scanning-fails");
    const appDir = fixture("app");
    const layout = fixture("app", "dashboard", "layout.tsx");
    const packageEntry = fixture("packages", "design-system", "index.js");
    const packageStyles = fixture("packages", "design-system", "styles.css");

    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;

    await rscImport(
      plugin,
      createContext("rsc", {
        "design-system": { id: packageEntry, external: true },
      }) as never,
      "design-system",
      layout,
    );

    await expect(
      resolveId!.call(
        createContext("client", { "./styles.css": packageStyles }) as never,
        "./styles.css",
        packageEntry,
        { isEntry: false },
      ),
    ).resolves.toBeNull();
  });

  it("ignores import-like comments and strings while scanning external packages", async () => {
    const fixture = fixtureCase(
      "ignores-import-like-comments-and-strings-while-scanning-external-packages",
    );
    const appDir = fixture("app");
    const layout = fixture("app", "layout.tsx");
    const packageEntry = fixture("packages", "design-system", "index.js");
    const fakeStyles = fixture("packages", "design-system", "fake.css");

    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    expect(resolveId).toBeTypeOf("function");

    await rscImport(
      plugin,
      createContext("rsc", { "design-system": { id: packageEntry, external: true } }) as never,
      "design-system",
      layout,
    );

    await expect(
      resolveId!.call(
        createContext("client", { "./fake.css": fakeStyles }) as never,
        "./fake.css",
        packageEntry,
        { isEntry: false },
      ),
    ).resolves.toBeNull();
  });

  it("follows bare package re-exports through Vite resolution", async () => {
    const fixture = fixtureCase("follows-bare-package-re-exports-through-vite-resolution");
    const appDir = fixture("app");
    const layout = fixture("app", "layout.tsx");
    const packageA = fixture("packages", "package-a", "index.js");
    const packageB = fixture("packages", "package-b", "index.js");
    const packageStyles = fixture("packages", "package-b", "styles.css");

    const resolutions = new Map([
      ["package-a", { id: packageA, external: true }],
      ["package-b", { id: packageB, external: true }],
      ["./styles.css", { id: packageStyles }],
    ]);
    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;

    await rscImport(
      plugin,
      createContext("rsc", (source) => resolutions.get(source) ?? null) as never,
      "package-a",
      layout,
    );

    await expect(
      resolveId!.call(
        createContext("client", { "./styles.css": packageStyles }) as never,
        "./styles.css",
        packageB,
        { isEntry: false },
      ),
    ).resolves.toSatisfy((id: unknown) => typeof id === "string" && id.charCodeAt(0) === 0);
  });

  it("does not register external package CSS imports whose resolved ids return values", async () => {
    const fixture = fixtureCase(
      "does-not-register-external-package-css-imports-whose-resolved-ids-return-values",
    );
    const appDir = fixture("app");
    const layout = fixture("app", "layout.tsx");
    const packageEntry = fixture("packages", "design-system", "index.js");
    const stylesheet = fixture("packages", "design-system", "theme.css");

    for (const query of ["?inline", "?raw", "?url"] as const) {
      const resolvedStylesheet = `${stylesheet}${query}`;
      const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
      const resolveId =
        typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
      const context = createContext("rsc", (source, importer) => {
        if (source === "design-system") return { id: packageEntry, external: true };
        if (source === "./theme-value" && importer === packageEntry) return resolvedStylesheet;
        return null;
      });

      await rscImport(plugin, context, "design-system", layout);
      await expect(
        resolveId!.call(
          createContext("client", { "./theme-value": resolvedStylesheet }) as never,
          "./theme-value",
          packageEntry,
          { isEntry: false },
        ),
      ).resolves.toBeNull();
    }
  });

  it("scans each external package root independently", async () => {
    const fixture = fixtureCase("scans-each-external-package-root-independently");
    const appDir = fixture("app");
    const layout = fixture("app", "layout.tsx");
    const resolutions = new Map<string, string | { id: string; external?: boolean }>();
    const packageData: Array<{ entry: string; styles: string }> = [];
    for (const packageName of ["package-a", "package-b"]) {
      const entry = fixture("packages", packageName, "index.js");
      const styles = fixture("packages", packageName, "styles.css");
      resolutions.set(packageName, { id: entry, external: true });
      resolutions.set(`${entry}:./styles.css`, styles);
      packageData.push({ entry, styles });
    }

    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    const context = createContext(
      "rsc",
      (source, importer) =>
        resolutions.get(importer ? `${importer}:${source}` : source) ??
        resolutions.get(source) ??
        null,
    );
    for (const packageName of ["package-a", "package-b"]) {
      await rscImport(plugin, context, packageName, layout);
    }

    for (const { entry, styles } of packageData) {
      await expect(
        resolveId!.call(
          createContext("client", { "./styles.css": styles }) as never,
          "./styles.css",
          entry,
          { isEntry: false },
        ),
      ).resolves.toSatisfy((id: unknown) => typeof id === "string" && id.charCodeAt(0) === 0);
    }
  });

  it("only excludes Vite queries that return CSS as a value", async () => {
    const appDir = path.resolve("/app");
    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    expect(resolveId).toBeTypeOf("function");

    const layout = path.join(appDir, "dashboard", "layout.tsx");
    const client = path.join(appDir, "dashboard", "client.tsx");
    const stylesheet = path.join(appDir, "dashboard", "global.css");
    await rscConsumer(plugin, client, layout);

    for (const query of ["?cache=1", "?theme=dark#fragment"]) {
      const source = `./global.css${query}`;
      const resolved = `${stylesheet}${query}`;
      await rscImport(
        plugin,
        createContext("rsc", { [source]: resolved }) as never,
        source,
        layout,
      );
      await expect(
        resolveId!.call(createContext("client", { [source]: resolved }) as never, source, client, {
          isEntry: false,
        }),
      ).resolves.toSatisfy((id: unknown) => typeof id === "string" && id.charCodeAt(0) === 0);
    }

    for (const query of ["?inline", "?raw", "?url", "?cache=1&inline"] as const) {
      const source = `./global.css${query}`;
      await expect(
        resolveId!.call(
          createContext("client", { [source]: `${stylesheet}${query}` }) as never,
          source,
          client,
          { isEntry: false },
        ),
      ).resolves.toBeNull();
    }
  });

  it("classifies extensionless aliases from their resolved CSS paths", async () => {
    const fixture = fixtureCase("classifies-extensionless-aliases-from-their-resolved-css-paths");
    const appDir = fixture("app");
    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    expect(resolveId).toBeTypeOf("function");

    const layout = fixture("app", "dashboard", "layout.tsx");
    const client = fixture("app", "dashboard", "client.tsx");
    const stylesheet = fixture("src", "styles", "global.css");

    await rscImport(
      plugin,
      createContext("rsc", { "@/styles/global": stylesheet }) as never,
      "@/styles/global",
      layout,
    );
    await rscConsumer(plugin, client, layout);
    await expect(
      resolveId!.call(
        createContext("client", { "@/styles/global": stylesheet }) as never,
        "@/styles/global",
        client,
        { isEntry: false },
      ),
    ).resolves.toSatisfy((id: unknown) => typeof id === "string" && id.charCodeAt(0) === 0);

    for (const query of ["?inline", "?raw", "?url"] as const) {
      const source = `@/styles/global${query}`;
      await expect(
        resolveId!.call(
          createContext("client", { [source]: stylesheet }) as never,
          source,
          client,
          { isEntry: false },
        ),
      ).resolves.toBeNull();

      const resolved = `${stylesheet}${query}`;
      const queriedPlugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
      const queriedResolveId =
        typeof queriedPlugin.resolveId === "object"
          ? queriedPlugin.resolveId.handler
          : queriedPlugin.resolveId;
      await rscImport(
        queriedPlugin,
        createContext("rsc", { "@/styles/value": resolved }),
        "@/styles/value",
        layout,
      );
      await rscConsumer(queriedPlugin, client, layout);
      await expect(
        queriedResolveId!.call(
          createContext("client", { "@/styles/value": resolved }) as never,
          "@/styles/value",
          client,
          { isEntry: false },
        ),
      ).resolves.toBeNull();
    }
  });

  it("classifies bare package exports from their resolved CSS paths", async () => {
    const fixture = fixtureCase("classifies-bare-package-exports-from-their-resolved-css-paths");
    const appDir = fixture("app");
    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    expect(resolveId).toBeTypeOf("function");

    const layout = fixture("app", "dashboard", "layout.tsx");
    const client = fixture("app", "dashboard", "client.tsx");
    // packages/theme-package/package.json maps "./styles" to this file.
    const stylesheet = fixture("packages", "theme-package", "dist", "global.css");

    await rscImport(
      plugin,
      createContext("rsc", { "theme-package/styles": stylesheet }) as never,
      "theme-package/styles",
      layout,
    );
    await rscConsumer(plugin, client, layout);
    await expect(
      resolveId!.call(
        createContext("client", { "theme-package/styles": stylesheet }) as never,
        "theme-package/styles",
        client,
        { isEntry: false },
      ),
    ).resolves.toSatisfy((id: unknown) => typeof id === "string" && id.charCodeAt(0) === 0);

    for (const query of ["?inline", "?raw", "?url"] as const) {
      const resolved = `${stylesheet}${query}`;
      const queriedPlugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
      const queriedResolveId =
        typeof queriedPlugin.resolveId === "object"
          ? queriedPlugin.resolveId.handler
          : queriedPlugin.resolveId;
      await rscImport(
        queriedPlugin,
        createContext("rsc", { "theme-package/value": resolved }),
        "theme-package/value",
        layout,
      );
      await rscConsumer(queriedPlugin, client, layout);
      await expect(
        queriedResolveId!.call(
          createContext("client", { "theme-package/value": resolved }) as never,
          "theme-package/value",
          client,
          { isEntry: false },
        ),
      ).resolves.toBeNull();
    }
  });

  it("does not propagate layout ownership through dynamic imports", async () => {
    const appDir = path.resolve("/project/app");
    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    const resolveDynamicImport =
      typeof plugin.resolveDynamicImport === "object"
        ? plugin.resolveDynamicImport.handler
        : plugin.resolveDynamicImport;
    expect(resolveId).toBeTypeOf("function");
    expect(resolveDynamicImport).toBeTypeOf("function");

    const layout = path.join(appDir, "dashboard", "layout.tsx");
    const dynamicClient = path.join(appDir, "dashboard", "dynamic-client.tsx");
    const layoutStylesheet = path.join(appDir, "dashboard", "layout.css");
    const stylesheet = path.join(appDir, "dashboard", "dynamic.css");

    await rscImport(
      plugin,
      createContext("rsc", layoutStylesheet) as never,
      "./layout.css",
      layout,
    );
    await rscImport(plugin, createContext("rsc", dynamicClient), "./dynamic-client", layout, {
      dynamic: true,
    });
    await rscImport(
      plugin,
      createContext("rsc", stylesheet) as never,
      "./dynamic.css",
      dynamicClient,
    );

    await expect(
      resolveId!.call(
        createContext("client", stylesheet) as never,
        "./dynamic.css",
        dynamicClient,
        { isEntry: false },
      ),
    ).resolves.toBeNull();
  });

  it("keeps shared CSS before the separate hybrid Pages build starts", async () => {
    const fixture = fixtureCase("keeps-shared-css-before-the-separate-hybrid-pages-build-starts");
    const appDir = fixture("app");
    const pagesDir = fixture("pages");
    const appBuildPlugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => pagesDir,
    );
    const appResolveId =
      typeof appBuildPlugin.resolveId === "object"
        ? appBuildPlugin.resolveId.handler
        : appBuildPlugin.resolveId;
    expect(appResolveId).toBeTypeOf("function");

    const layout = fixture("app", "dashboard", "layout.tsx");
    const appHelper = fixture("app", "dashboard", "shared.tsx");
    const pagesRoute = fixture("pages", "shared.tsx");
    const pagesHelper = fixture("src", "pages-shared-helper.tsx");
    const sharedClient = fixture("src", "shared-client.tsx");
    const stylesheet = fixture("src", "shared.css");

    const resolvedIds = (source: string, importer?: string) => {
      if (!importer) return null;
      const extensions = ["", ".ts", ".tsx", ".js", ".jsx"];
      const candidate = toSlash(path.resolve(path.dirname(importer), source));
      for (const extension of extensions) {
        const resolved = `${candidate}${extension}`;
        if (resolved === pagesHelper || resolved === sharedClient || resolved === stylesheet) {
          return resolved;
        }
      }
      return null;
    };

    for (const [source, importer, resolved] of [
      ["./shared", layout, appHelper],
      ["@shared/client", appHelper, sharedClient],
      ["./shared.css", sharedClient, stylesheet],
    ] as const) {
      await rscImport(
        appBuildPlugin,
        createContext("rsc", { [source]: resolved }),
        source,
        importer,
      );
    }

    await runPagesServerDiscovery(appBuildPlugin, resolvedIds);

    await expect(
      appResolveId!.call(
        createContext("client", resolvedIds) as never,
        "./shared.css",
        sharedClient,
        { isEntry: false },
      ),
    ).resolves.toBeNull();

    const pagesBuildPlugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => pagesDir,
    );
    const pagesResolveId =
      typeof pagesBuildPlugin.resolveId === "object"
        ? pagesBuildPlugin.resolveId.handler
        : pagesBuildPlugin.resolveId;
    expect(pagesResolveId).toBeTypeOf("function");

    await pagesResolveId!.call(
      createContext("ssr", resolvedIds) as never,
      "../src/pages-shared-helper",
      pagesRoute,
      { isEntry: false },
    );
    await pagesResolveId!.call(
      createContext("ssr", resolvedIds) as never,
      "./shared-client",
      pagesHelper,
      { isEntry: false },
    );
  });

  it("pre-scans configured MDX Pages routes before the App client build", async () => {
    // pages/shared.mdx imports ../src/shared-client.
    const fixture = fixtureCase(
      "pre-scans-configured-mdx-pages-routes-before-the-app-client-build",
    );
    const appDir = fixture("app");
    const pagesDir = fixture("pages");
    const layout = fixture("app", "dashboard", "layout.tsx");
    const appHelper = fixture("app", "dashboard", "shared.tsx");
    const sharedClient = fixture("src", "shared-client.tsx");
    const stylesheet = fixture("src", "shared.css");

    const plugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => pagesDir,
      { getPageExtensions: () => ["mdx", "tsx"] },
    );
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    await runPagesServerDiscovery(plugin, (source, importer) => {
      if (!importer) return null;
      if (source === "../src/shared-client") return sharedClient;
      if (source === "./shared.css") return stylesheet;
      return null;
    });

    for (const [source, importer, resolved] of [
      ["./shared", layout, appHelper],
      ["@shared/client", appHelper, sharedClient],
      ["./shared.css", sharedClient, stylesheet],
    ] as const) {
      await rscImport(
        plugin,
        createContext("rsc", { [source]: resolved }) as never,
        source,
        importer,
      );
    }

    await expect(
      resolveId!.call(createContext("client", stylesheet) as never, "./shared.css", sharedClient, {
        isEntry: false,
      }),
    ).resolves.toBeNull();
  });

  it("pre-scans multi-dot configured Pages extensions", async () => {
    const fixture = fixtureCase("pre-scans-multi-dot-configured-pages-extensions");
    const appDir = fixture("app");
    const pagesDir = fixture("pages");
    const layout = fixture("app", "dashboard", "layout.tsx");
    const appHelper = fixture("app", "dashboard", "shared.tsx");
    const pagesRoute = fixture("pages", "shared.page.tsx");
    const pagesHelper = fixture("src", "pages-helper.ts");
    const sharedClient = fixture("src", "shared-client.tsx");
    const stylesheet = fixture("src", "shared.css");

    const resolutions = new Map([
      [`${pagesRoute}:../src/pages-helper`, pagesHelper],
      [`${pagesHelper}:./shared-client`, sharedClient],
      [`${sharedClient}:./shared.css`, stylesheet],
    ]);
    const plugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => pagesDir,
      { getPageExtensions: () => ["page.tsx"] },
    );
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    await runPagesServerDiscovery(plugin, (source, importer) =>
      importer ? (resolutions.get(`${importer}:${source}`) ?? null) : null,
    );

    for (const [source, importer, resolved] of [
      ["./shared", layout, appHelper],
      ["@shared/client", appHelper, sharedClient],
      ["./shared.css", sharedClient, stylesheet],
    ] as const) {
      await rscImport(
        plugin,
        createContext("rsc", { [source]: resolved }) as never,
        source,
        importer,
      );
    }

    await expect(
      resolveId!.call(createContext("client", stylesheet) as never, "./shared.css", sharedClient, {
        isEntry: false,
      }),
    ).resolves.toBeNull();
  });

  it("does not scan Pages API routes as browser consumers", async () => {
    const fixture = fixtureCase("does-not-scan-pages-api-routes-as-browser-consumers");
    const appDir = fixture("app");
    const pagesDir = fixture("pages");
    const layout = fixture("app", "dashboard", "layout.tsx");
    const appHelper = fixture("app", "dashboard", "shared.tsx");
    const pagesRoute = fixture("pages", "index.tsx");
    const apiRoute = fixture("pages", "api", "instrumentation.ts");
    const pagesHelper = fixture("src", "pages-helper.ts");
    const instrumentationState = fixture("src", "instrumentation-state.ts");
    const sharedClient = fixture("src", "shared-client.tsx");
    const stylesheet = fixture("src", "shared.css");

    const resolvedSources: string[] = [];
    const resolutions = new Map([
      [`${pagesRoute}:../src/pages-helper`, pagesHelper],
      [`${pagesHelper}:./shared-client`, sharedClient],
      [`${sharedClient}:./shared.css`, stylesheet],
      [`${apiRoute}:../../src/instrumentation-state`, instrumentationState],
      [`${instrumentationState}:node:fs`, "node:fs"],
    ]);
    const plugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => pagesDir,
    );
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    await runPagesServerDiscovery(plugin, (source, importer) => {
      if (!importer) return null;
      resolvedSources.push(`${importer}:${source}`);
      return resolutions.get(`${importer}:${source}`) ?? null;
    });

    for (const [source, importer, resolved] of [
      ["./shared", layout, appHelper],
      ["@shared/client", appHelper, sharedClient],
      ["./shared.css", sharedClient, stylesheet],
    ] as const) {
      await rscImport(
        plugin,
        createContext("rsc", { [source]: resolved }) as never,
        source,
        importer,
      );
    }

    await expect(
      resolveId!.call(createContext("client", stylesheet) as never, "./shared.css", sharedClient, {
        isEntry: false,
      }),
    ).resolves.toBeNull();
    expect(resolvedSources).toContain(`${pagesRoute}:../src/pages-helper`);
    expect(resolvedSources).not.toContain(`${apiRoute}:../../src/instrumentation-state`);
    expect(resolvedSources).not.toContain(`${instrumentationState}:node:fs`);
  });

  it("scans a root pages/api file as a page", async () => {
    // pages/api.tsx is a page, not an API route: vinext's pagesRouter routes
    // it as /api. It imports src/shared-client.tsx, which imports shared.css.
    const fixture = fixtureCase("scans-a-root-pages-api-file-as-a-page");
    const appDir = fixture("app");
    const pagesDir = fixture("pages");
    const layout = fixture("app", "dashboard", "layout.tsx");
    const sharedClient = fixture("src", "shared-client.tsx");
    const stylesheet = fixture("src", "shared.css");

    const plugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => pagesDir,
    );
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    const resolutions: Record<string, string> = {
      "../src/shared-client": sharedClient,
      "./shared.css": stylesheet,
    };
    await runPagesServerDiscovery(plugin, (source) => resolutions[source] ?? null);

    await rscImport(plugin, createContext("rsc", stylesheet) as never, "./shared.css", layout);
    await rscConsumer(plugin, sharedClient, layout);

    await expect(
      resolveId!.call(createContext("client", stylesheet) as never, "./shared.css", sharedClient, {
        isEntry: false,
      }),
    ).resolves.toBeNull();
  });

  it("completes Pages discovery after observing only part of the server graph", async () => {
    const fixture = fixtureCase(
      "completes-pages-discovery-after-observing-only-part-of-the-server-graph",
    );
    const appDir = fixture("app");
    const pagesDir = fixture("pages");
    const layout = fixture("app", "dashboard", "layout.tsx");
    const appHelper = fixture("app", "dashboard", "shared.tsx");
    const firstPage = fixture("pages", "index.tsx");
    const secondPage = fixture("pages", "other.tsx");
    const firstHelper = fixture("src", "first-helper.ts");
    const sharedClient = fixture("src", "shared-client.tsx");
    const stylesheet = fixture("src", "shared.css");

    const plugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => pagesDir,
    );
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    const resolutions = new Map([
      [`${appHelper}:../../src/shared-client`, sharedClient],
      [`${firstPage}:../src/first-helper`, firstHelper],
      [`${secondPage}:../src/shared-client`, sharedClient],
      [`${sharedClient}:./shared.css`, stylesheet],
    ]);

    for (const [source, importer, resolved] of [
      ["./shared", layout, appHelper],
      ["../../src/shared-client", appHelper, sharedClient],
      ["./shared.css", sharedClient, stylesheet],
    ] as const) {
      await rscImport(
        plugin,
        createContext("rsc", { [source]: resolved }) as never,
        source,
        importer,
      );
    }

    await resolveId!.call(
      createContext("pages_router_cloudflare", { "../src/first-helper": firstHelper }) as never,
      "../src/first-helper",
      firstPage,
      { isEntry: false },
    );

    await runPagesServerDiscovery(
      plugin,
      (source, importer) => (importer ? (resolutions.get(`${importer}:${source}`) ?? null) : null),
      "pages_router_cloudflare",
    );

    await expect(
      resolveId!.call(
        createContext("client", (source, importer) =>
          importer ? (resolutions.get(`${importer}:${source}`) ?? null) : null,
        ) as never,
        "./shared.css",
        sharedClient,
        { isEntry: false },
      ),
    ).resolves.toBeNull();
  });

  it("does not treat import-like prose in configured .md Pages routes as ESM", async () => {
    // pages/shared.md contains `import "../src/pages-helper"` as Markdown prose.
    const fixture = fixtureCase(
      "does-not-treat-import-like-prose-in-configured-md-pages-routes-as-esm",
    );
    const appDir = fixture("app");
    const pagesDir = fixture("pages");
    const layout = fixture("app", "dashboard", "layout.tsx");
    const appHelper = fixture("app", "dashboard", "shared.tsx");
    const sharedClient = fixture("src", "shared-client.tsx");
    const stylesheet = fixture("src", "shared.css");

    const plugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => pagesDir,
      { getPageExtensions: () => ["md", "tsx"] },
    );
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    for (const [source, importer, resolved] of [
      ["./shared", layout, appHelper],
      ["@shared/client", appHelper, sharedClient],
      ["./shared.css", sharedClient, stylesheet],
    ] as const) {
      await rscImport(
        plugin,
        createContext("rsc", { [source]: resolved }) as never,
        source,
        importer,
      );
    }

    const clientResolution = await resolveId!.call(
      createContext("client", stylesheet) as never,
      "./shared.css",
      sharedClient,
      { isEntry: false },
    );
    if (typeof clientResolution !== "string") {
      throw new TypeError("Expected the client CSS resolution to be a virtual module ID");
    }
    expect(clientResolution.startsWith("\0vinext:layout-owned-global-css/")).toBe(true);
  });

  it("preserves MDX filenames for remark and recma plugins", async () => {
    const fixture = fixtureCase("preserves-mdx-filenames-for-remark-and-recma-plugins");
    const appDir = fixture("app");
    const pagesDir = fixture("pages");
    const layout = fixture("app", "dashboard", "layout.tsx");
    const appHelper = fixture("app", "dashboard", "shared.tsx");
    // Each route contains `import "../src/pages-helper"` followed by a heading.
    const pagesRoutes = [
      fixture("pages", "markdown.md"),
      fixture("pages", "content.mdx"),
      fixture("pages", "custom.article"),
    ];
    const pagesHelper = fixture("src", "pages-helper.ts");
    const sharedClient = fixture("src", "shared-client.tsx");
    const stylesheet = fixture("src", "shared.css");

    const remarkFiles: Array<{ path: string; firstNodeType: string }> = [];
    const recmaPaths: string[] = [];
    const captureRemarkPath =
      () => (tree: { children?: Array<{ type?: string }> }, file: { path?: string }) => {
        remarkFiles.push({
          path: String(file.path),
          firstNodeType: String(tree.children?.[0]?.type),
        });
      };
    const captureRecmaPath = () => (_tree: unknown, file: { path?: string }) => {
      recmaPaths.push(String(file.path));
    };
    const resolutions = new Map([
      ...pagesRoutes.map(
        (pagesRoute) => [`${pagesRoute}:../src/pages-helper`, pagesHelper] as const,
      ),
      [`${pagesHelper}:./shared-client`, sharedClient],
      [`${sharedClient}:./shared.css`, stylesheet],
    ]);
    const plugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => pagesDir,
      {
        getPageExtensions: () => ["md", "mdx", "article", "tsx"],
        getMdxOptions: () => ({
          remarkPlugins: [captureRemarkPath],
          recmaPlugins: [captureRecmaPath],
        }),
      },
    );
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    await runPagesServerDiscovery(plugin, (source, importer) =>
      importer ? (resolutions.get(`${importer}:${source}`) ?? null) : null,
    );

    for (const [source, importer, resolved] of [
      ["./shared", layout, appHelper],
      ["@shared/client", appHelper, sharedClient],
      ["./shared.css", sharedClient, stylesheet],
    ] as const) {
      await rscImport(
        plugin,
        createContext("rsc", { [source]: resolved }) as never,
        source,
        importer,
      );
    }

    await expect(
      resolveId!.call(createContext("client", stylesheet) as never, "./shared.css", sharedClient, {
        isEntry: false,
      }),
    ).resolves.toBeNull();
    const expectedPaths = [...pagesRoutes].sort();
    expect(remarkFiles.sort((left, right) => left.path.localeCompare(right.path))).toEqual(
      [
        { path: pagesRoutes[0], firstNodeType: "paragraph" },
        { path: pagesRoutes[1], firstNodeType: "mdxjsEsm" },
        { path: pagesRoutes[2], firstNodeType: "mdxjsEsm" },
      ].sort((left, right) => left.path.localeCompare(right.path)),
    );
    expect(recmaPaths.sort()).toEqual(expectedPaths);
  });

  it("follows MDX ESM while ignoring code blocks and comments", async () => {
    // pages/shared.mdx has real ESM imports/exports of pages-helper,
    // named-export-helper and star-export-helper, plus import-like lines inside
    // a backtick fence, a tilde fence, an indented code block, an HTML comment
    // and a JSX comment that must not be followed.
    const fixture = fixtureCase("follows-mdx-esm-while-ignoring-code-blocks-and-comments");
    const appDir = fixture("app");
    const pagesDir = fixture("pages");
    const layout = fixture("app", "dashboard", "layout.tsx");
    const appHelper = fixture("app", "dashboard", "shared.tsx");
    const pagesRoute = fixture("pages", "shared.mdx");
    const pagesHelper = fixture("src", "pages-helper.ts");
    const namedExportHelper = fixture("src", "named-export-helper.ts");
    const starExportHelper = fixture("src", "star-export-helper.ts");
    const fencedBacktickHelper = fixture("src", "fenced-backtick.ts");
    const fencedTildeHelper = fixture("src", "fenced-tilde.ts");
    const indentedHelper = fixture("src", "indented.ts");
    const htmlCommentHelper = fixture("src", "html-comment.ts");
    const jsxCommentHelper = fixture("src", "jsx-comment.ts");
    const sharedClient = fixture("src", "shared-client.tsx");
    const stylesheet = fixture("src", "shared.css");

    const resolvedSources: string[] = [];
    const resolutions = new Map([
      [`${pagesRoute}:../src/pages-helper`, pagesHelper],
      [`${pagesRoute}:../src/named-export-helper`, namedExportHelper],
      [`${pagesRoute}:../src/star-export-helper`, starExportHelper],
      [`${pagesRoute}:../src/fenced-backtick`, fencedBacktickHelper],
      [`${pagesRoute}:../src/fenced-tilde`, fencedTildeHelper],
      [`${pagesRoute}:../src/indented`, indentedHelper],
      [`${pagesRoute}:../src/html-comment`, htmlCommentHelper],
      [`${pagesRoute}:../src/jsx-comment`, jsxCommentHelper],
      [`${pagesHelper}:./shared-client`, sharedClient],
      [`${namedExportHelper}:./shared-client`, sharedClient],
      [`${starExportHelper}:./shared-client`, sharedClient],
      [`${fencedBacktickHelper}:./shared-client`, sharedClient],
      [`${fencedTildeHelper}:./shared-client`, sharedClient],
      [`${indentedHelper}:./shared-client`, sharedClient],
      [`${htmlCommentHelper}:./shared-client`, sharedClient],
      [`${jsxCommentHelper}:./shared-client`, sharedClient],
      [`${sharedClient}:./shared.css`, stylesheet],
    ]);
    const plugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => pagesDir,
      { getPageExtensions: () => ["mdx", "tsx"] },
    );
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    await runPagesServerDiscovery(plugin, (source, importer) => {
      if (!importer) return null;
      resolvedSources.push(`${importer}:${source}`);
      return resolutions.get(`${importer}:${source}`) ?? null;
    });

    for (const [source, importer, resolved] of [
      ["./shared", layout, appHelper],
      ["@shared/client", appHelper, sharedClient],
      ["./shared.css", sharedClient, stylesheet],
    ] as const) {
      await rscImport(
        plugin,
        createContext("rsc", { [source]: resolved }) as never,
        source,
        importer,
      );
    }

    await expect(
      resolveId!.call(createContext("client", stylesheet) as never, "./shared.css", sharedClient, {
        isEntry: false,
      }),
    ).resolves.toBeNull();
    expect(resolvedSources).toContain(`${pagesRoute}:../src/pages-helper`);
    expect(resolvedSources).toContain(`${pagesRoute}:../src/named-export-helper`);
    expect(resolvedSources).toContain(`${pagesRoute}:../src/star-export-helper`);
    expect(resolvedSources).not.toContain(`${pagesRoute}:../src/fenced-backtick`);
    expect(resolvedSources).not.toContain(`${pagesRoute}:../src/fenced-tilde`);
    expect(resolvedSources).not.toContain(`${pagesRoute}:../src/indented`);
    expect(resolvedSources).not.toContain(`${pagesRoute}:../src/html-comment`);
    expect(resolvedSources).not.toContain(`${pagesRoute}:../src/jsx-comment`);
  });

  it("uses Pages SSR conditions when pre-scanning conditional exports", async () => {
    // pages/shared.tsx imports "conditional-package"; the SSR resolver maps it to
    // src/conditional-server.ts (which reaches the shared CSS) rather than
    // src/conditional-client.ts.
    const fixture = fixtureCase("uses-pages-ssr-conditions-when-pre-scanning-conditional-exports");
    const appDir = fixture("app");
    const pagesDir = fixture("pages");
    const layout = fixture("app", "dashboard", "layout.tsx");
    const appHelper = fixture("app", "dashboard", "shared.tsx");
    const serverEntry = fixture("src", "conditional-server.ts");
    const sharedClient = fixture("src", "shared-client.tsx");
    const stylesheet = fixture("src", "shared.css");

    const plugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => pagesDir,
    );
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    await runPagesServerDiscovery(plugin, (source) => {
      if (source === "conditional-package") return serverEntry;
      if (source === "./shared-client") return sharedClient;
      if (source === "./shared.css") return stylesheet;
      return null;
    });

    for (const [source, importer, resolved] of [
      ["./shared", layout, appHelper],
      ["@shared/client", appHelper, sharedClient],
      ["./shared.css", sharedClient, stylesheet],
    ] as const) {
      await rscImport(
        plugin,
        createContext("rsc", { [source]: resolved }) as never,
        source,
        importer,
      );
    }

    await expect(
      resolveId!.call(createContext("client", stylesheet) as never, "./shared.css", sharedClient, {
        isEntry: false,
      }),
    ).resolves.toBeNull();
  });

  it("places route files the generated entry loads at their own segment", async () => {
    const appDir = path.resolve("/app");
    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    const entry = "\0virtual:vinext-rsc-entry";
    const rootLayout = path.join(appDir, "layout.tsx");
    const rootStylesheet = path.join(appDir, "global.css");
    const layout = path.join(appDir, "dashboard", "layout.tsx");
    const stylesheet = path.join(appDir, "dashboard", "global.css");
    const page = path.join(appDir, "dashboard", "settings", "page.tsx");
    const pageClient = path.join(appDir, "dashboard", "settings", "client.tsx");
    const otherPage = path.join(appDir, "marketing", "page.tsx");
    const otherClient = path.join(appDir, "dashboard", "shared-client.tsx");
    const globalError = path.join(appDir, "global-error.tsx");
    const globalErrorClient = path.join(appDir, "error-client.tsx");
    const orphan = path.join(appDir, "dashboard", "orphan.tsx");

    await rscImport(plugin, createContext("rsc", stylesheet) as never, "./global.css", layout);
    await rscImport(
      plugin,
      createContext("rsc", rootStylesheet) as never,
      "./global.css",
      rootLayout,
    );
    for (const routeFile of [rootLayout, layout, page, otherPage]) {
      await rscConsumer(plugin, routeFile, entry, { dynamic: true });
    }
    await rscConsumer(plugin, globalError, entry);
    await rscConsumer(plugin, pageClient, page);
    await rscConsumer(plugin, otherClient, otherPage);
    await rscConsumer(plugin, globalErrorClient, globalError);

    const resolve = (source: string, resolved: string, importer: string) =>
      resolveId!.call(createContext("client", resolved) as never, source, importer, {
        isEntry: false,
      });

    // A page under the layout renders inside it.
    await expect(resolve("../global.css", stylesheet, pageClient)).resolves.toSatisfy(
      (id: unknown) => typeof id === "string" && id.startsWith("\0vinext:layout-owned-global-css/"),
    );
    // A page outside it doesn't, even though the component sits under it.
    await expect(resolve("./global.css", stylesheet, otherClient)).resolves.toBeNull();
    // global-error renders without the root layout.
    await expect(resolve("./global.css", rootStylesheet, globalErrorClient)).resolves.toBeNull();
    // A module nothing is known to import keeps its CSS.
    await expect(resolve("./global.css", stylesheet, orphan)).resolves.toBeNull();
  });

  it("records what client references import in the browser", async () => {
    // app/dashboard/inner.tsx (a client reference the dashboard layout renders)
    // loads component.tsx with next/dynamic. app/marketing/widget.tsx (a client
    // reference of the marketing page) imports app/dashboard/nested.tsx.
    // component.tsx and nested.tsx import the layout's shared.css.
    const fixture = fixtureCase("records-the-client-graph-of-client-references");
    const appDir = fixture("app");
    const layout = fixture("app", "dashboard", "layout.tsx");
    const stylesheet = fixture("app", "dashboard", "shared.css");
    const inner = fixture("app", "dashboard", "inner.tsx");
    const component = fixture("app", "dashboard", "component.tsx");
    const nested = fixture("app", "dashboard", "nested.tsx");
    const marketingPage = fixture("app", "marketing", "page.tsx");
    const widget = fixture("app", "marketing", "widget.tsx");

    const plugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => null,
      { getClientReferenceIds: () => [inner, widget] },
    );
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;

    await rscImport(plugin, createContext("rsc", stylesheet) as never, "./shared.css", layout);
    await rscConsumer(plugin, layout, "\0virtual:vinext-rsc-entry", { dynamic: true });
    await rscConsumer(plugin, marketingPage, "\0virtual:vinext-rsc-entry", { dynamic: true });
    await rscConsumer(plugin, inner, layout);
    await rscConsumer(plugin, widget, marketingPage);

    const resolutions = new Map([
      [`${inner}:./component`, component],
      [`${widget}:../dashboard/nested`, nested],
      [`${component}:./shared.css`, stylesheet],
      [`${nested}:./shared.css`, stylesheet],
    ]);
    await runClientBuildStart(plugin, (source, importer) =>
      importer ? (resolutions.get(`${importer}:${source}`) ?? null) : null,
    );

    await expect(
      resolveId!.call(createContext("client", stylesheet) as never, "./shared.css", component, {
        isEntry: false,
      }),
    ).resolves.toSatisfy(
      (id: unknown) => typeof id === "string" && id.startsWith("\0vinext:layout-owned-global-css/"),
    );
    // /marketing loads nested.tsx without the dashboard layout.
    await expect(
      resolveId!.call(createContext("client", stylesheet) as never, "./shared.css", nested, {
        isEntry: false,
      }),
    ).resolves.toBeNull();
  });

  it("records literal require() calls of client modules", async () => {
    // app/dashboard/inner.tsx (a client reference the dashboard layout renders)
    // imports shared-client.tsx, which imports the layout's shared.css.
    // app/marketing/widget.js (a client reference of the marketing page)
    // require()s the same shared-client.tsx, which the build bundles.
    const fixture = fixtureCase("records-literal-require-calls-in-client-modules");
    const appDir = fixture("app");
    const layout = fixture("app", "dashboard", "layout.tsx");
    const stylesheet = fixture("app", "dashboard", "shared.css");
    const inner = fixture("app", "dashboard", "inner.tsx");
    const sharedClient = fixture("app", "dashboard", "shared-client.tsx");
    const marketingPage = fixture("app", "marketing", "page.tsx");
    const widget = fixture("app", "marketing", "widget.js");

    const plugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => null,
      { getClientReferenceIds: () => [inner, widget] },
    );
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;

    await rscImport(plugin, createContext("rsc", stylesheet) as never, "./shared.css", layout);
    await rscConsumer(plugin, layout, "\0virtual:vinext-rsc-entry", { dynamic: true });
    await rscConsumer(plugin, marketingPage, "\0virtual:vinext-rsc-entry", { dynamic: true });
    await rscConsumer(plugin, inner, layout);
    await rscConsumer(plugin, widget, marketingPage);

    const resolutions = new Map([
      [`${inner}:./shared-client`, sharedClient],
      [`${widget}:../dashboard/shared-client`, sharedClient],
      [`${sharedClient}:./shared.css`, stylesheet],
    ]);
    await runClientBuildStart(plugin, (source, importer) =>
      importer ? (resolutions.get(`${importer}:${source}`) ?? null) : null,
    );

    // /marketing loads shared-client.tsx without the dashboard layout.
    await expect(
      resolveId!.call(createContext("client", stylesheet) as never, "./shared.css", sharedClient, {
        isEntry: false,
      }),
    ).resolves.toBeNull();
  });

  it("keeps CSS when a client module's imports can't all be read", async () => {
    // app/dashboard/inner.tsx imports ./component and a template-literal path.
    const fixture = fixtureCase("keeps-css-when-a-client-import-cannot-be-read");
    const appDir = fixture("app");
    const layout = fixture("app", "dashboard", "layout.tsx");
    const stylesheet = fixture("app", "dashboard", "shared.css");
    const inner = fixture("app", "dashboard", "inner.tsx");
    const component = fixture("app", "dashboard", "component.tsx");

    const plugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => null,
      { getClientReferenceIds: () => [inner] },
    );
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;

    await rscImport(plugin, createContext("rsc", stylesheet) as never, "./shared.css", layout);
    await rscConsumer(plugin, inner, layout);
    await runClientBuildStart(plugin, (source) => (source === "./component" ? component : null));

    await expect(
      resolveId!.call(createContext("client", stylesheet) as never, "./shared.css", component, {
        isEntry: false,
      }),
    ).resolves.toBeNull();
  });

  it("keeps CSS when a client import resolves to a virtual module", async () => {
    // app/dashboard/inner.tsx imports "virtual:shared", which only a plugin's
    // resolveId hook resolves, and whose imports the scan can't read.
    const fixture = fixtureCase("keeps-css-when-a-client-import-resolves-to-a-virtual-module");
    const appDir = fixture("app");
    const layout = fixture("app", "dashboard", "layout.tsx");
    const stylesheet = fixture("app", "dashboard", "shared.css");
    const inner = fixture("app", "dashboard", "inner.tsx");
    const component = fixture("app", "dashboard", "component.tsx");

    const plugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => null,
      { getClientReferenceIds: () => [inner] },
    );
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;

    await rscImport(plugin, createContext("rsc", stylesheet) as never, "./shared.css", layout);
    await rscConsumer(plugin, inner, layout);
    const resolutions: Record<string, string> = {
      "./component": component,
      "virtual:shared": "\0virtual:shared",
    };
    await runClientBuildStart(plugin, (source) => resolutions[source] ?? null);

    await expect(
      resolveId!.call(createContext("client", stylesheet) as never, "./shared.css", component, {
        isEntry: false,
      }),
    ).resolves.toBeNull();
  });

  it("only treats lowercase layout and template files as owners", async () => {
    // The App Router's file matcher is case-sensitive: Layout.tsx is an
    // ordinary component, which owns nothing.
    const appDir = path.resolve("/app");
    const plugin = createLayoutOwnedGlobalCssPlugin(() => appDir);
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    const component = path.join(appDir, "dashboard", "Layout.tsx");
    const stylesheet = path.join(appDir, "dashboard", "global.css");
    const descendant = path.join(appDir, "dashboard", "widget.tsx");

    await rscImport(plugin, createContext("rsc", stylesheet) as never, "./global.css", component);
    await rscConsumer(plugin, descendant, component);

    await expect(
      resolveId!.call(createContext("client", stylesheet) as never, "./global.css", descendant, {
        isEntry: false,
      }),
    ).resolves.toBeNull();
  });

  it("uses browser conditions when pre-scanning Pages consumers", async () => {
    // pages/shared.tsx imports "conditional-package"; the browser resolves it to
    // src/conditional-browser.ts (which reaches the shared CSS) and the server
    // to src/conditional-node.ts (which doesn't).
    const fixture = fixtureCase("uses-browser-conditions-when-pre-scanning-pages-consumers");
    const appDir = fixture("app");
    const pagesDir = fixture("pages");
    const layout = fixture("app", "dashboard", "layout.tsx");
    const appHelper = fixture("app", "dashboard", "shared.tsx");
    const browserEntry = fixture("src", "conditional-browser.ts");
    const nodeEntry = fixture("src", "conditional-node.ts");
    const sharedClient = fixture("src", "shared-client.tsx");
    const stylesheet = fixture("src", "shared.css");

    const plugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => pagesDir,
    );
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    const resolveWith = (packageEntry: string) => (source: string) => {
      if (source === "conditional-package") return packageEntry;
      if (source === "./shared-client") return sharedClient;
      if (source === "./shared.css") return stylesheet;
      return null;
    };
    await runPagesServerDiscovery(plugin, resolveWith(nodeEntry));

    for (const [source, importer, resolved] of [
      ["./shared", layout, appHelper],
      ["@shared/client", appHelper, sharedClient],
      ["./shared.css", sharedClient, stylesheet],
    ] as const) {
      await rscImport(
        plugin,
        createContext("rsc", { [source]: resolved }) as never,
        source,
        importer,
      );
    }
    await rscConsumer(plugin, layout, "\0virtual:vinext-rsc-entry", { dynamic: true });

    await runClientBuildStart(plugin, resolveWith(browserEntry));

    await expect(
      resolveId!.call(createContext("client", stylesheet) as never, "./shared.css", sharedClient, {
        isEntry: false,
      }),
    ).resolves.toBeNull();
  });

  it("falls back conservatively when the Pages pre-scan exceeds its bound", async () => {
    const fixture = fixtureCase(
      "falls-back-conservatively-when-the-pages-pre-scan-exceeds-its-bound",
    );
    const appDir = fixture("app");
    const pagesDir = fixture("pages");
    const layout = fixture("app", "dashboard", "layout.tsx");
    const appHelper = fixture("app", "dashboard", "shared.tsx");
    const pagesRoute = fixture("pages", "shared.tsx");
    const chainOne = fixture("src", "one.ts");
    const chainTwo = fixture("src", "two.ts");
    const sharedClient = fixture("src", "shared-client.tsx");
    const stylesheet = fixture("src", "shared.css");

    const resolutions = new Map([
      [`${pagesRoute}:../src/one`, chainOne],
      [`${chainOne}:./two`, chainTwo],
      [`${chainTwo}:./shared-client`, sharedClient],
      [`${sharedClient}:./shared.css`, stylesheet],
    ]);
    const plugin = createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => pagesDir,
      { maxPagesGraphModules: 2 },
    );
    const resolveId =
      typeof plugin.resolveId === "object" ? plugin.resolveId.handler : plugin.resolveId;
    await runPagesServerDiscovery(plugin, (source, importer) =>
      importer ? (resolutions.get(`${importer}:${source}`) ?? null) : null,
    );

    for (const [source, importer, resolved] of [
      ["./shared", layout, appHelper],
      ["@shared/client", appHelper, sharedClient],
      ["./shared.css", sharedClient, stylesheet],
    ] as const) {
      await rscImport(
        plugin,
        createContext("rsc", { [source]: resolved }) as never,
        source,
        importer,
      );
    }

    await expect(
      resolveId!.call(createContext("client", stylesheet) as never, "./shared.css", sharedClient, {
        isEntry: false,
      }),
    ).resolves.toBeNull();
  });
});
