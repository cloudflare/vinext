import path from "node:path";
import { describe, it, expect } from "vite-plus/test";
import type { Plugin } from "vite";
import vinext from "../packages/vinext/src/index.js";
import {
  extractPackageName,
  extractPackageImportSpecifier,
  clientReferenceDedupPlugin,
} from "../packages/vinext/src/plugins/client-reference-dedup.js";

describe("extractPackageName", () => {
  it("extracts a regular package name", () => {
    expect(extractPackageName("/project/node_modules/react/index.js")).toBe("react");
  });

  it("extracts a scoped package name", () => {
    expect(extractPackageName("/project/node_modules/@mantine/core/esm/MantineProvider.mjs")).toBe(
      "@mantine/core",
    );
  });

  it("handles nested node_modules (uses last segment)", () => {
    expect(extractPackageName("/project/node_modules/foo/node_modules/@bar/baz/lib/index.js")).toBe(
      "@bar/baz",
    );
  });

  it("handles package name with no subpath", () => {
    expect(extractPackageName("/project/node_modules/lodash")).toBe("lodash");
  });

  it("returns null for paths without node_modules", () => {
    expect(extractPackageName("/project/src/components/Foo.tsx")).toBeNull();
  });

  it("returns null for incomplete scoped package", () => {
    expect(extractPackageName("/project/node_modules/@org")).toBeNull();
  });

  it("handles deeply nested submodule paths", () => {
    expect(
      extractPackageName(
        "/project/node_modules/@mantine/core/esm/components/TextInput/TextInput.mjs",
      ),
    ).toBe("@mantine/core");
  });
});

// Shape of fumadocs-ui@16's package.json: subpath exports only, no ".".
const subpathOnlyPackageJson = JSON.stringify({
  name: "fumadocs-ui",
  type: "module",
  exports: {
    "./components/tabs": {
      types: "./dist/components/tabs.d.ts",
      import: "./dist/components/tabs.js",
    },
    "./layouts/docs": {
      types: "./dist/layouts/docs/index.d.ts",
      import: "./dist/layouts/docs/index.js",
    },
  },
});

describe("extractPackageImportSpecifier", () => {
  it("preserves exported package subpaths instead of collapsing them to the package root", async () => {
    const result = await extractPackageImportSpecifier(
      "/project/node_modules/widget-lib/client/button.js",
      async () =>
        JSON.stringify({
          name: "widget-lib",
          exports: {
            ".": "./index.js",
            "./client/button": "./client/button.js",
          },
        }),
    );

    expect(result).toEqual({
      packageName: "widget-lib",
      specifier: "widget-lib/client/button",
    });
  });

  it("preserves scoped exported package subpaths", async () => {
    const result = await extractPackageImportSpecifier(
      "/project/node_modules/@scope/widget/client/button.js",
      async () =>
        JSON.stringify({
          name: "@scope/widget",
          exports: {
            ".": "./index.js",
            "./client/button": "./client/button.js",
          },
        }),
    );

    expect(result).toEqual({
      packageName: "@scope/widget",
      specifier: "@scope/widget/client/button",
    });
  });

  it("preserves package subpaths declared with export patterns", async () => {
    const result = await extractPackageImportSpecifier(
      "/project/node_modules/widget-lib/dist/client/button.js",
      async () =>
        JSON.stringify({
          name: "widget-lib",
          exports: {
            ".": "./dist/index.js",
            "./client/*": "./dist/client/*.js",
          },
        }),
    );

    expect(result).toEqual({
      packageName: "widget-lib",
      specifier: "widget-lib/client/button",
    });
  });

  it("preserves package subpaths declared with conditional exports", async () => {
    const result = await extractPackageImportSpecifier(
      "/project/node_modules/widget-lib/dist/client/button.js",
      async () =>
        JSON.stringify({
          name: "widget-lib",
          exports: {
            ".": {
              import: "./dist/index.mjs",
              default: "./dist/index.js",
            },
            "./client/button": {
              import: "./dist/client/button.mjs",
              default: "./dist/client/button.js",
            },
          },
        }),
    );

    expect(result).toEqual({
      packageName: "widget-lib",
      specifier: "widget-lib/client/button",
    });
  });

  it("keeps private package internals on the package root when exports block deep imports", async () => {
    const result = await extractPackageImportSpecifier(
      "/project/node_modules/fake-context-lib/internal/context.js",
      async () =>
        JSON.stringify({
          name: "fake-context-lib",
          exports: {
            ".": "./index.js",
          },
        }),
    );

    expect(result).toEqual({
      packageName: "fake-context-lib",
      specifier: "fake-context-lib",
    });
  });

  it("maps an exported file of a package without a root export to its subpath", async () => {
    const result = await extractPackageImportSpecifier(
      "/project/node_modules/fumadocs-ui/dist/layouts/docs/index.js",
      async () => subpathOnlyPackageJson,
    );

    expect(result).toEqual({
      packageName: "fumadocs-ui",
      specifier: "fumadocs-ui/layouts/docs",
    });
  });

  it("returns null for an unexported file of a package without a root export", async () => {
    const result = await extractPackageImportSpecifier(
      "/project/node_modules/fumadocs-ui/dist/layouts/docs/client.js",
      async () => subpathOnlyPackageJson,
    );

    expect(result).toBeNull();
  });

  it("returns null for an unexported file when the root export is null", async () => {
    const result = await extractPackageImportSpecifier(
      "/project/node_modules/widget-lib/internal/context.js",
      async () =>
        JSON.stringify({
          name: "widget-lib",
          exports: {
            ".": null,
            "./client/button": "./client/button.js",
          },
        }),
    );

    expect(result).toBeNull();
  });

  it.each([
    ["an empty exports object", {}],
    ["an empty exports array", []],
    ["an empty conditions object", { import: {}, default: [] }],
    ["an empty root entry", { ".": {}, "./client/button": "./client/button.js" }],
  ])("returns null for an unexported file when exports is %s", async (_label, exportsValue) => {
    const result = await extractPackageImportSpecifier(
      "/project/node_modules/widget-lib/internal/context.js",
      async () => JSON.stringify({ name: "widget-lib", exports: exportsValue }),
    );

    expect(result).toBeNull();
  });

  it("keeps unexported internals on the package root for a string exports target", async () => {
    const result = await extractPackageImportSpecifier(
      "/project/node_modules/fake-context-lib/internal/context.js",
      async () => JSON.stringify({ name: "fake-context-lib", exports: "./index.js" }),
    );

    expect(result).toEqual({
      packageName: "fake-context-lib",
      specifier: "fake-context-lib",
    });
  });

  it("returns null when package.json cannot be read", async () => {
    const result = await extractPackageImportSpecifier(
      "/project/node_modules/widget-lib/internal/context.js",
      async () => {
        throw new Error("ENOENT");
      },
    );

    expect(result).toBeNull();
  });

  it("preserves legacy deep imports when package exports do not restrict subpaths", async () => {
    const result = await extractPackageImportSpecifier(
      "/project/node_modules/legacy-lib/client/button.js",
      async () =>
        JSON.stringify({
          name: "legacy-lib",
          main: "index.js",
        }),
    );

    expect(result).toEqual({
      packageName: "legacy-lib",
      specifier: "legacy-lib/client/button.js",
    });
  });

  it("maps extensionless legacy main entries back to the package root", async () => {
    const result = await extractPackageImportSpecifier(
      "/project/node_modules/legacy-lib/dist/index.js",
      async () =>
        JSON.stringify({
          name: "legacy-lib",
          main: "dist/index",
        }),
    );

    expect(result).toEqual({
      packageName: "legacy-lib",
      specifier: "legacy-lib",
    });
  });
});

describe("clientReferenceDedupPlugin", () => {
  const plugin = clientReferenceDedupPlugin({
    readFile: async (packageJsonPath) =>
      JSON.stringify({
        name: path.posix.basename(path.posix.dirname(packageJsonPath)),
        exports: { ".": "./index.js" },
      }),
  });
  const resolveId = (plugin.resolveId as any).handler;
  const load = (plugin.load as any).handler;

  // `resolve` stands in for Vite's resolver: by default every specifier
  // resolves, as it does for a package that exports it under the client's
  // conditions.
  function createContext(
    envName: string,
    resolve: (specifier: string) => Promise<{ id: string } | null> = async (specifier) => ({
      id: `/project/node_modules/.vite/deps/${specifier}.js`,
    }),
  ) {
    return { environment: { name: envName }, resolve };
  }

  describe("resolveId", () => {
    it("redirects absolute node_modules imports from proxy modules in client env", async () => {
      const ctx = createContext("client");
      const result = await resolveId.call(
        ctx,
        "/project/node_modules/@mantine/core/esm/MantineProvider.mjs",
        "\0virtual:vite-rsc/client-in-server-package-proxy/abc123",
      );
      expect(result).toBe("\0vinext:dedup/@mantine/core");
    });

    it.runIf(process.platform === "win32")(
      "redirects Vite-normalized Windows drive paths from proxy modules",
      async () => {
        const ctx = createContext("client");
        const viteId = path.join(
          "C:\\project",
          "node_modules",
          "@testmodule",
          "core",
          "esm",
          "test.mjs",
        );
        const result = await resolveId.call(
          ctx,
          viteId,
          "\0virtual:vite-rsc/client-in-server-package-proxy/abc123",
        );
        expect(result).toBe("\0vinext:dedup/@testmodule/core");
      },
    );

    it("preserves package subpaths when package exports map them", async () => {
      const subpathPlugin = clientReferenceDedupPlugin({
        readFile: async () =>
          JSON.stringify({
            name: "widget-lib",
            exports: {
              ".": "./index.js",
              "./client/button": "./client/button.js",
            },
          }),
      });
      const subpathResolveId = (subpathPlugin.resolveId as any).handler;
      const ctx = createContext("client");
      const result = await subpathResolveId.call(
        ctx,
        "/project/node_modules/widget-lib/client/button.js",
        "\0virtual:vite-rsc/client-in-server-package-proxy/abc123",
      );

      expect(result).toBe("\0vinext:dedup/widget-lib/client/button");
    });

    it("keeps blocked private internals on the package root", async () => {
      const privateInternalPlugin = clientReferenceDedupPlugin({
        readFile: async () =>
          JSON.stringify({
            name: "fake-context-lib",
            exports: {
              ".": "./index.js",
            },
          }),
      });
      const privateInternalResolveId = (privateInternalPlugin.resolveId as any).handler;
      const ctx = createContext("client");
      const result = await privateInternalResolveId.call(
        ctx,
        "/project/node_modules/fake-context-lib/internal/context.js",
        "\0virtual:vite-rsc/client-in-server-package-proxy/abc123",
      );

      expect(result).toBe("\0vinext:dedup/fake-context-lib");
    });

    it("leaves unexported internals of a package without a root export on their original path", async () => {
      const subpathOnlyPlugin = clientReferenceDedupPlugin({
        readFile: async () => subpathOnlyPackageJson,
      });
      const subpathOnlyResolveId = (subpathOnlyPlugin.resolveId as any).handler;
      const ctx = createContext("client");
      const result = await subpathOnlyResolveId.call(
        ctx,
        "/project/node_modules/fumadocs-ui/dist/layouts/docs/client.js",
        "\0virtual:vite-rsc/client-in-server-package-proxy/abc123",
      );

      expect(result).toBeUndefined();
    });

    it("redirects exported files of a package without a root export to their subpath", async () => {
      const subpathOnlyPlugin = clientReferenceDedupPlugin({
        readFile: async () => subpathOnlyPackageJson,
      });
      const subpathOnlyResolveId = (subpathOnlyPlugin.resolveId as any).handler;
      const ctx = createContext("client");
      const result = await subpathOnlyResolveId.call(
        ctx,
        "/project/node_modules/fumadocs-ui/dist/layouts/docs/index.js",
        "\0virtual:vite-rsc/client-in-server-package-proxy/abc123",
      );

      expect(result).toBe("\0vinext:dedup/fumadocs-ui/layouts/docs");
    });

    it("leaves the original path when Vite can't resolve the root under the client's conditions", async () => {
      const typesOnlyRootPlugin = clientReferenceDedupPlugin({
        readFile: async () =>
          JSON.stringify({
            name: "widget-lib",
            exports: { ".": { types: "./index.d.ts" } },
          }),
      });
      const typesOnlyRootResolveId = (typesOnlyRootPlugin.resolveId as any).handler;
      const resolvedSpecifiers: string[] = [];
      // What Vite throws for this package.json in the client environment.
      const ctx = createContext("client", async (specifier) => {
        resolvedSpecifiers.push(specifier);
        throw new Error(
          `"." is not exported under the conditions ["module", "browser", "development", "import"] from package /project/node_modules/${specifier}`,
        );
      });
      const result = await typesOnlyRootResolveId.call(
        ctx,
        "/project/node_modules/widget-lib/internal/context.js",
        "\0virtual:vite-rsc/client-in-server-package-proxy/abc123",
      );

      expect(resolvedSpecifiers).toEqual(["widget-lib"]);
      expect(result).toBeUndefined();
    });

    it("leaves the original path when Vite resolves the specifier to nothing", async () => {
      const ctx = createContext("client", async () => null);
      const result = await resolveId.call(
        ctx,
        "/project/node_modules/@mantine/core/esm/MantineProvider.mjs",
        "\0virtual:vite-rsc/client-in-server-package-proxy/abc123",
      );

      expect(result).toBeUndefined();
    });

    it("skips non-client environments", async () => {
      const ctx = createContext("rsc");
      const result = await resolveId.call(
        ctx,
        "/project/node_modules/@mantine/core/esm/MantineProvider.mjs",
        "\0virtual:vite-rsc/client-in-server-package-proxy/abc123",
      );
      expect(result).toBeUndefined();
    });

    it("skips imports not from proxy modules", async () => {
      const ctx = createContext("client");
      const result = await resolveId.call(
        ctx,
        "/project/node_modules/@mantine/core/esm/MantineProvider.mjs",
        "/project/src/App.tsx",
      );
      expect(result).toBeUndefined();
    });

    it("skips non-absolute paths", async () => {
      const ctx = createContext("client");
      const result = await resolveId.call(
        ctx,
        "@mantine/core",
        "\0virtual:vite-rsc/client-in-server-package-proxy/abc123",
      );
      expect(result).toBeUndefined();
    });

    it("skips paths without node_modules", async () => {
      const ctx = createContext("client");
      const result = await resolveId.call(
        ctx,
        "/project/src/components/Foo.tsx",
        "\0virtual:vite-rsc/client-in-server-package-proxy/abc123",
      );
      expect(result).toBeUndefined();
    });

    it("skips when importer is undefined", async () => {
      const ctx = createContext("client");
      const result = await resolveId.call(ctx, "/project/node_modules/react/index.js", undefined);
      expect(result).toBeUndefined();
    });

    it("respects optimizeDeps.exclude from resolved config", async () => {
      const excludePlugin = clientReferenceDedupPlugin();
      // Simulate configResolved with @mantine/core excluded
      (excludePlugin.configResolved as any)({
        environments: {
          client: { optimizeDeps: { exclude: ["@mantine/core"] } },
        },
        optimizeDeps: {},
      });
      const excludeResolveId = (excludePlugin.resolveId as any).handler;
      const ctx = createContext("client");
      const result = await excludeResolveId.call(
        ctx,
        "/project/node_modules/@mantine/core/esm/MantineProvider.mjs",
        "\0virtual:vite-rsc/client-in-server-package-proxy/abc123",
      );
      expect(result).toBeUndefined();
    });

    it("falls back to top-level optimizeDeps.exclude", async () => {
      const excludePlugin = clientReferenceDedupPlugin();
      (excludePlugin.configResolved as any)({
        optimizeDeps: { exclude: ["some-pkg"] },
      });
      const excludeResolveId = (excludePlugin.resolveId as any).handler;
      const ctx = createContext("client");
      const result = await excludeResolveId.call(
        ctx,
        "/project/node_modules/some-pkg/dist/index.mjs",
        "\0virtual:vite-rsc/client-in-server-package-proxy/abc123",
      );
      expect(result).toBeUndefined();
    });
  });

  describe("load", () => {
    it("re-exports from the bare specifier for scoped packages", () => {
      const result = load.call({}, "\0vinext:dedup/@mantine/core");
      expect(result).toContain('"@mantine/core"');
    });

    it("re-exports from the bare specifier for unscoped packages", () => {
      const result = load.call({}, "\0vinext:dedup/react");
      expect(result).toContain('"react"');
    });

    it("re-exports from preserved package subpaths", () => {
      const result = load.call({}, "\0vinext:dedup/widget-lib/client/button");
      expect(result).toContain('"widget-lib/client/button"');
    });

    it("skips non-dedup module IDs", () => {
      const result = load.call({}, "\0some-other-virtual-module");
      expect(result).toBeUndefined();
    });
  });

  describe("plugin metadata", () => {
    it("has correct name", () => {
      expect(plugin.name).toBe("vinext:client-reference-dedup");
    });

    it("enforces pre", () => {
      expect(plugin.enforce).toBe("pre");
    });

    it("applies only in serve mode", () => {
      expect(plugin.apply).toBe("serve");
    });
  });
});

describe("vinext experimental.clientReferenceDedup", () => {
  function getPluginNames(options?: Parameters<typeof vinext>[0]) {
    return ((vinext(options) as Plugin[]).flat(Infinity) as Plugin[])
      .map((plugin) => plugin?.name)
      .filter(Boolean);
  }

  it("does not register clientReferenceDedupPlugin by default", () => {
    expect(getPluginNames()).not.toContain("vinext:client-reference-dedup");
  });

  it("registers clientReferenceDedupPlugin when explicitly enabled", () => {
    expect(
      getPluginNames({
        experimental: { clientReferenceDedup: true },
      }),
    ).toContain("vinext:client-reference-dedup");
  });
});
