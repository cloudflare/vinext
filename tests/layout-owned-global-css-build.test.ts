import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createBuilder } from "vite";
import { createLayoutOwnedGlobalCssPlugin } from "../packages/vinext/src/plugins/layout-owned-global-css.js";

const FIXTURES_DIR = path.resolve(import.meta.dirname, "fixtures/layout-owned-global-css");
const temporaryDirectories: string[] = [];
const cloudflarePagesExample = path.resolve(
  import.meta.dirname,
  "../examples/pages-router-cloudflare",
);

// Builds write dist/ into the project root, so each build runs against a
// throwaway copy of the checked-in fixture instead of the fixture itself.
async function copyFixture(caseName: string): Promise<string> {
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-layout-css-build-"));
  temporaryDirectories.push(projectDir);
  await fs.cp(path.join(FIXTURES_DIR, caseName), projectDir, { recursive: true });
  return projectDir;
}

// pages/index.js imports src/shared.js, which imports src/global.css.
async function createPagesFixture(): Promise<string> {
  return copyFixture("resolves-pages-imports-through-server-build-environments");
}

async function buildPagesFixture(projectDir: string, serverEnvironmentName: string): Promise<void> {
  const pagesDir = path.join(projectDir, "pages");
  const input = path.join(pagesDir, "index.js");
  const plugin = createLayoutOwnedGlobalCssPlugin(
    () => path.join(projectDir, "app"),
    () => pagesDir,
  );
  const builder = await createBuilder({
    root: projectDir,
    configFile: false,
    logLevel: "error",
    plugins: [plugin],
    environments: {
      [serverEnvironmentName]: {
        consumer: "server",
        build: {
          ssr: true,
          outDir: `dist/${serverEnvironmentName}`,
          rolldownOptions: { input },
        },
      },
      client: {
        consumer: "client",
        build: {
          outDir: "dist/client",
          rolldownOptions: { input },
        },
      },
    },
  });

  await builder.build(builder.environments[serverEnvironmentName]);
  await builder.build(builder.environments.client);
}

// app/layout.js and src/client.js import src/shared.js (which imports
// src/global.css). pages/index.js imports node_modules/conditional-package,
// whose "workerd" export re-exports src/shared.js and whose "default" export
// does not.
async function createConditionalExportFixture(): Promise<string> {
  return copyFixture("uses-cloudflare-server-conditions-when-scanning-pages-consumers");
}

async function buildConditionalExportFixture(projectDir: string): Promise<string> {
  const appDir = path.join(projectDir, "app");
  const pagesDir = path.join(projectDir, "pages");
  const plugin = createLayoutOwnedGlobalCssPlugin(
    () => appDir,
    () => pagesDir,
  );
  const builder = await createBuilder({
    root: projectDir,
    configFile: false,
    logLevel: "error",
    plugins: [plugin],
    environments: {
      rsc: {
        consumer: "server",
        build: {
          ssr: true,
          outDir: "dist/rsc",
          rolldownOptions: { input: path.join(appDir, "layout.js") },
        },
      },
      pages_router_cloudflare: {
        consumer: "server",
        resolve: {
          conditions: ["workerd", "worker", "module", "browser"],
          noExternal: ["conditional-package"],
        },
        build: {
          ssr: true,
          outDir: "dist/pages",
          rolldownOptions: { input: path.join(pagesDir, "index.js") },
        },
      },
      client: {
        consumer: "client",
        build: {
          outDir: "dist/client",
          cssCodeSplit: false,
          rolldownOptions: { input: path.join(projectDir, "src", "client.js") },
        },
      },
    },
  });

  await builder.build(builder.environments.rsc);
  await builder.build(builder.environments.pages_router_cloudflare);
  await builder.build(builder.environments.client);

  const pagesOutputDir = path.join(projectDir, "dist", "pages");
  const pagesOutputFiles = await fs.readdir(pagesOutputDir, { recursive: true });
  const pagesJavaScriptFiles = pagesOutputFiles.filter((file) => /\.[cm]?js$/.test(file));
  const pagesJavaScript = (
    await Promise.all(
      pagesJavaScriptFiles.map((file) => fs.readFile(path.join(pagesOutputDir, file), "utf8")),
    )
  ).join("\n");
  if (!pagesJavaScript.includes("workerd-conditional-export")) {
    throw new Error(
      `Expected the Pages build to use the workerd conditional export. Emitted JavaScript: ${pagesJavaScript}`,
    );
  }
  if (pagesJavaScript.includes("default-conditional-export")) {
    throw new Error("Expected the Pages build not to use the default conditional export.");
  }

  const clientOutputDir = path.join(projectDir, "dist", "client");
  const outputFiles = await fs.readdir(clientOutputDir, { recursive: true });
  const cssFiles = outputFiles.filter((file) => file.endsWith(".css"));
  if (cssFiles.length === 0) {
    throw new Error(
      `Expected the client build to emit CSS. Emitted files: ${outputFiles.join(", ")}`,
    );
  }
  const cssContents = await Promise.all(
    cssFiles.map((file) => fs.readFile(path.join(clientOutputDir, file), "utf8")),
  );
  return cssContents.join("\n");
}

// app/dashboard/layout.js imports global.css and the client component
// inner.js, which imports shared.js (which imports global.css too).
// src/outside.js, a client root outside the layout, imports ./placeholder.js,
// which a user plugin redirects to app/dashboard/shared.js.
async function buildPluginRedirectFixture(projectDir: string): Promise<string> {
  const appDir = path.join(projectDir, "app");
  const inner = path.join(appDir, "dashboard", "inner.js");
  const shared = path.join(appDir, "dashboard", "shared.js");
  const outside = path.join(projectDir, "src", "outside.js");
  const plugin = createLayoutOwnedGlobalCssPlugin(
    () => appDir,
    () => null,
    { getClientReferenceIds: () => [inner, outside] },
  );
  const redirectPlugin = {
    name: "test:redirect-placeholder",
    enforce: "pre" as const,
    resolveId(source: string) {
      return source === "./placeholder.js" ? shared : null;
    },
  };
  const builder = await createBuilder({
    root: projectDir,
    configFile: false,
    logLevel: "error",
    plugins: [plugin, redirectPlugin],
    environments: {
      rsc: {
        consumer: "server",
        build: {
          ssr: true,
          outDir: "dist/rsc",
          rolldownOptions: { input: path.join(appDir, "dashboard", "layout.js") },
        },
      },
      client: {
        consumer: "client",
        build: {
          outDir: "dist/client",
          cssCodeSplit: false,
          rolldownOptions: { input: path.join(projectDir, "src", "client.js") },
        },
      },
    },
  });

  await builder.build(builder.environments.rsc);
  await builder.build(builder.environments.client);

  const clientOutputDir = path.join(projectDir, "dist", "client");
  const outputFiles = await fs.readdir(clientOutputDir, { recursive: true });
  const cssContents = await Promise.all(
    outputFiles
      .filter((file) => file.endsWith(".css"))
      .map((file) => fs.readFile(path.join(clientOutputDir, file), "utf8")),
  );
  return cssContents.join("\n");
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("layout-owned global CSS production builds", () => {
  it("resolves Pages imports through the plain SSR build environment", async () => {
    const projectDir = await createPagesFixture();

    await expect(buildPagesFixture(projectDir, "ssr")).resolves.toBeUndefined();
  });

  it("resolves Pages imports through a Cloudflare-style named server environment", async () => {
    const projectDir = await createPagesFixture();

    await expect(buildPagesFixture(projectDir, "pages_router_cloudflare")).resolves.toBeUndefined();
  });

  it("uses Cloudflare server conditions when scanning Pages consumers", async () => {
    const projectDir = await createConditionalExportFixture();

    await expect(buildConditionalExportFixture(projectDir)).resolves.toContain(
      ".conditional-export-owner",
    );
  });

  it("follows client imports that a plugin's resolveId hook redirects", async () => {
    const projectDir = await copyFixture("follows-client-imports-a-plugin-redirects");

    await expect(buildPluginRedirectFixture(projectDir)).resolves.toContain(".layout-owned");
  });

  it("completes the actual Cloudflare Pages Router production build", async () => {
    const outputDir = path.join(cloudflarePagesExample, "dist");
    await fs.rm(outputDir, { recursive: true, force: true });

    try {
      expect(() =>
        execFileSync("vp", ["build"], {
          cwd: cloudflarePagesExample,
          stdio: "pipe",
          timeout: 30_000,
        }),
      ).not.toThrow();

      await expect(
        fs.stat(path.join(outputDir, "client", ".vite", "manifest.json")),
      ).resolves.toBeDefined();
    } finally {
      await fs.rm(outputDir, { recursive: true, force: true });
    }
  });
});
