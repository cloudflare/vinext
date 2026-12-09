/**
 * Optimized barrels stay in the server bundle, as Next.js adds every
 * optimizePackageImports entry to `transpilePackages`
 * (packages/next/src/build/webpack-config.ts, `finalTranspilePackages`). A
 * barrel resolved as external can't be rewritten and loads whole.
 */
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vite-plus/test";
import {
  DEFAULT_OPTIMIZE_PACKAGES,
  getOptimizedPackageNames,
} from "../packages/vinext/src/plugins/optimize-imports.js";

async function setupAppRouterConfigTest(prefix: string, nextConfig: string) {
  const vinext = (await import("../packages/vinext/src/index.js")).default;
  const mainPlugin = vinext().find(
    (plugin: any) => plugin.name === "vinext:config" && typeof plugin.config === "function",
  );
  expect(mainPlugin).toBeDefined();

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  await fsp.symlink(
    path.resolve(import.meta.dirname, "../node_modules"),
    path.join(root, "node_modules"),
    "junction",
  );
  await fsp.mkdir(path.join(root, "app"), { recursive: true });
  await fsp.writeFile(
    path.join(root, "app", "layout.tsx"),
    `export default function RootLayout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }`,
  );
  await fsp.writeFile(
    path.join(root, "app", "page.tsx"),
    `export default function Home() { return <h1>Home</h1>; }`,
  );
  await fsp.writeFile(path.join(root, "next.config.mjs"), nextConfig);

  return {
    config(userConfig: Record<string, unknown> = {}, command: "serve" | "build" = "serve") {
      return (mainPlugin as any).config(
        { root, build: {}, plugins: [], ...userConfig },
        { command },
      );
    },
    cleanup: () => fsp.rm(root, { recursive: true, force: true }),
  };
}

describe("getOptimizedPackageNames", () => {
  it("maps optimized specifiers to package names, with or without the defaults", () => {
    const names = getOptimizedPackageNames(["my-barrel", "@scope/icons/solid", "./local"]);
    expect(names).toEqual(expect.arrayContaining(["lucide-react", "my-barrel", "@scope/icons"]));
    // "react-icons/ai" and its siblings collapse into one package name.
    expect(names.filter((name) => name === "react-icons")).toHaveLength(1);
    expect(names).not.toContain("./local");
    expect(names).not.toContain("react-icons/ai");

    expect(
      getOptimizedPackageNames(["my-barrel", "@heroicons/react/24/solid"], {
        includeDefaults: false,
      }),
    ).toEqual(["my-barrel", "@heroicons/react"]);
    expect(DEFAULT_OPTIMIZE_PACKAGES).toContain("@heroicons/react/24/solid");
  });
});

describe("optimized barrels under ssr.external: true", () => {
  // RSC bundles every optimized barrel so its imports can stop at "use client"
  // leaves; SSR bundles only the user's list, since a bundled package would
  // still import its other dependencies as externals.
  it("bundles optimized barrels on the server", async () => {
    const fixture = await setupAppRouterConfigTest(
      "vinext-optimize-no-external-",
      `export default { serverExternalPackages: ["lucide-react"], experimental: { optimizePackageImports: ["my-barrel"] } };`,
    );

    try {
      const result = await fixture.config({ ssr: { external: true } });

      expect(result.environments.rsc.resolve.external).toBe(true);
      const rscNoExternal = result.environments.rsc.resolve.noExternal;
      expect(rscNoExternal).toEqual(
        expect.arrayContaining(["@vercel/og", "antd", "react-aria-components", "my-barrel"]),
      );
      // A default-list package the app made a server external stays external.
      expect(rscNoExternal).not.toContain("lucide-react");
      for (const ssrNoExternal of [
        result.ssr.noExternal,
        result.environments.ssr.resolve.noExternal,
      ]) {
        expect(ssrNoExternal).toContain("@vercel/og");
        expect(ssrNoExternal).toContain("my-barrel");
        expect(ssrNoExternal).not.toContain("antd");
        expect(ssrNoExternal).not.toContain("react-aria-components");
      }
    } finally {
      await fixture.cleanup();
    }
  }, 15000);
});
