import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";
import { createLogger, createServer, type ViteDevServer } from "vite-plus";
import type { Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { toSlash } from "pathslash";
import os from "node:os";
import path from "node:path";
import {
  APP_FIXTURE_DIR,
  PAGES_FIXTURE_DIR,
  buildAppFixture,
  startFixtureServer,
  fetchHtml,
} from "./helpers.js";
import vinext from "../packages/vinext/src/index.js";

async function writeFixtureFile(
  root: string,
  relativePath: string,
  contents: string,
): Promise<void> {
  const file = path.join(root, relativePath);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, contents);
}

function visibleTextByTestId(html: string, testId: string): string {
  const attribute = `data-testid="${testId}"`;
  const attributeIndex = html.indexOf(attribute);
  if (attributeIndex === -1) throw new Error(`Missing ${attribute}`);
  const contentStart = html.indexOf(">", attributeIndex);
  const contentEnd = html.indexOf("</", contentStart);
  if (contentStart === -1 || contentEnd === -1) {
    throw new Error(`Missing element content for ${attribute}`);
  }
  return html
    .slice(contentStart + 1, contentEnd)
    .replaceAll("<!-- -->", "")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

describe("CJS interop (App Router)", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(APP_FIXTURE_DIR, { appRouter: true }));
  }, 30000);

  afterAll(async () => {
    await server?.close();
  });

  it("renders page that uses CJS require() and module.exports", async () => {
    const { res, html } = await fetchHtml(baseUrl, "/cjs/basic");
    expect(res.status).toBe(200);
    expect(html).toContain("cjs-basic");
    // React SSR may insert comment nodes between text and expressions
    // (e.g. "Random: <!-- -->4"), so use a regex.
    expect(html).toMatch(/Random:.*4/);
  });

  it("does not add a CommonJS export facade to project-local ESM bundles", async () => {
    // A linked workspace package's dist resolves outside node_modules. When it
    // inlines a CommonJS dependency, its wrapper mentions `exports.t`, which
    // must not become a second `export { t }` next to the bundle's own.
    const { res, html } = await fetchHtml(baseUrl, "/cjs/bundled-esm");
    expect(res.status).toBe(200);
    expect(visibleTextByTestId(html, "cjs-bundled-esm")).toBe("full:1.0.0");
  });

  it("keeps require() but not exports.* in a module that also exports ESM", async () => {
    const { res, html } = await fetchHtml(baseUrl, "/cjs/mixed-esm");
    expect(res.status).toBe(200);
    expect(visibleTextByTestId(html, "cjs-mixed-esm")).toBe("esm");
  });

  it("renders page that uses CJS require('server-only')", async () => {
    const { res, html } = await fetchHtml(baseUrl, "/cjs/server-only");
    expect(res.status).toBe(200);
    expect(html).toContain("cjs-server-only");
    expect(html).toContain("This page uses CJS require");
  });
});

describe("CJS interop (dependency scan)", () => {
  it("does not add a CommonJS export facade to project-local ESM bundles", async () => {
    // vite-plugin-commonjs's optimizer plugin loads and transforms files
    // without vinext's transform wrapper, so the optimizer must drop the same
    // export facade for app/cjs/bundled-esm and app/cjs/mixed-esm.
    const errors: string[] = [];
    const logger = createLogger("silent");
    logger.error = (message) => {
      errors.push(String(message));
    };
    // A fresh cache dir, so the optimizer always scans.
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), "vinext-cjs-scan-"));
    const server = await createServer({
      root: APP_FIXTURE_DIR,
      cacheDir,
      configFile: false,
      customLogger: logger,
      plugins: [vinext({ appDir: APP_FIXTURE_DIR })],
      server: { host: "127.0.0.1", port: 0 },
    });
    try {
      await server.listen();
      for (const environment of Object.values(server.environments)) {
        await (environment as { depsOptimizer?: { scanProcessing?: Promise<void> } }).depsOptimizer
          ?.scanProcessing;
      }
      expect(errors.filter((error) => error.includes("dependency scan"))).toEqual([]);
    } finally {
      await server.close();
      await rm(cacheDir, { recursive: true, force: true });
    }
  }, 60000);

  it("pre-bundles a linked CommonJS package from outside node_modules", async () => {
    // A linked workspace package resolves outside node_modules and reaches the
    // optimizer when it is listed in optimizeDeps.include. Its dynamic require()
    // must be expanded there, which Rolldown alone leaves to a runtime require.
    const linkedPackageDir = path.resolve(import.meta.dirname, "fixtures/linked-cjs-package");
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), "vinext-cjs-linked-"));
    const server = await createServer({
      root: APP_FIXTURE_DIR,
      cacheDir,
      configFile: false,
      customLogger: createLogger("silent"),
      plugins: [vinext({ appDir: APP_FIXTURE_DIR })],
      resolve: { alias: { "linked-cjs-package": linkedPackageDir } },
      optimizeDeps: { include: ["linked-cjs-package"] },
      server: { host: "127.0.0.1", port: 0 },
    });
    try {
      await server.listen();
      const optimizer = server.environments.client.depsOptimizer;
      await optimizer?.scanProcessing;
      // Discovered on the scan, then optimized once the first run commits.
      const info =
        optimizer?.metadata.optimized["linked-cjs-package"] ??
        optimizer?.metadata.discovered["linked-cjs-package"];
      expect(info?.src).toBe(toSlash(path.join(linkedPackageDir, "index.js")));
      await info?.processing;
      const optimized = await import(pathToFileURL(info!.file).href);
      expect(optimized.default.named).toBe("linked");
    } finally {
      await server.close();
      await rm(cacheDir, { recursive: true, force: true });
    }
  }, 60000);
});

describe("CJS interop (Pages Router)", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(PAGES_FIXTURE_DIR));
  }, 30000);

  afterAll(async () => {
    await server?.close();
  });

  it("renders page that uses CJS require() and module.exports", async () => {
    const { res, html } = await fetchHtml(baseUrl, "/cjs/basic");
    expect(res.status).toBe(200);
    expect(html).toContain("cjs-basic");
    // Pages Router SSR inserts React comment nodes between text and
    // expressions (e.g. "Random: <!-- -->4"), so use a regex.
    expect(html).toMatch(/Random:.*4/);
  });

  it("transforms project source that resembles a Nitro service output path", async () => {
    const nitroServer = await createServer({
      root: PAGES_FIXTURE_DIR,
      configFile: false,
      plugins: [vinext({ appDir: PAGES_FIXTURE_DIR })],
      environments: { nitro: { consumer: "server" } },
      server: { middlewareMode: true },
      logLevel: "silent",
    });
    try {
      const module = await nitroServer.environments.nitro.transformRequest(
        "/vite/services/local/entry.js",
      );
      expect(module?.code).toContain("[vite-plugin-commonjs] export-runtime-S");
    } finally {
      await nitroServer.close();
    }
  });
});

describe("CJS interop (Pages Router node_modules)", () => {
  let root: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(import.meta.dirname, ".pages-cjs-node-modules-"));
    await Promise.all([
      writeFixtureFile(root, "package.json", JSON.stringify({ private: true, type: "module" })),
      writeFixtureFile(
        root,
        "node_modules/cjs-node-package/package.json",
        JSON.stringify({ name: "cjs-node-package", version: "1.0.0", main: "index.js" }),
      ),
      writeFixtureFile(
        root,
        "node_modules/cjs-node-package/index.js",
        `const core = require("./core.js");\nmodule.exports = { value: core.value };`,
      ),
      writeFixtureFile(
        root,
        "node_modules/cjs-node-package/core.js",
        `module.exports = { value: "from-cjs-package" };`,
      ),
      writeFixtureFile(
        root,
        "pages/index.tsx",
        `import dep from "cjs-node-package";\nexport default function Page() { return <div data-testid="cjs-node-modules">{dep.value}</div>; }`,
      ),
    ]);
    ({ server, baseUrl } = await startFixtureServer(root));
  }, 60000);

  afterAll(async () => {
    await server?.close();
    await rm(root, { recursive: true, force: true });
  });

  it("renders a page that imports a CommonJS package from node_modules", async () => {
    const { res, html } = await fetchHtml(baseUrl, "/");
    expect(res.status).toBe(200);
    expect(visibleTextByTestId(html, "cjs-node-modules")).toBe("from-cjs-package");
  });
});

describe("CJS interop (App Router node_modules)", () => {
  let root: string;
  let server: ViteDevServer;
  let baseUrl: string;

  // cloudflare/vinext#666: the Pages Router fix (#585) is in its direct
  // runner; App Router loads modules through the rsc and ssr environments.
  beforeAll(async () => {
    root = await mkdtemp(path.join(import.meta.dirname, ".app-cjs-node-modules-"));
    await Promise.all([
      writeFixtureFile(root, "package.json", JSON.stringify({ private: true, type: "module" })),
      writeFixtureFile(
        root,
        "node_modules/cjs-node-package/package.json",
        JSON.stringify({ name: "cjs-node-package", version: "1.0.0", main: "index.js" }),
      ),
      writeFixtureFile(
        root,
        "node_modules/cjs-node-package/index.js",
        `const core = require("./core.js");\nmodule.exports = { value: core.value };`,
      ),
      writeFixtureFile(
        root,
        "node_modules/cjs-node-package/core.js",
        `module.exports = { value: "from-cjs-package" };`,
      ),
      writeFixtureFile(
        root,
        "app/layout.tsx",
        `export default function Layout({ children }) { return <html><body>{children}</body></html>; }`,
      ),
      writeFixtureFile(
        root,
        "app/page.tsx",
        `import dep from "cjs-node-package";\nimport { ClientValue } from "./client-value";\nexport default function Page() { return <><div data-testid="cjs-server">{dep.value}</div><ClientValue /></>; }`,
      ),
      writeFixtureFile(
        root,
        "app/client-value.tsx",
        `"use client";\nimport dep from "cjs-node-package";\nexport function ClientValue() { return <div data-testid="cjs-client">{dep.value}</div>; }`,
      ),
    ]);
    ({ server, baseUrl } = await startFixtureServer(root, { appRouter: true }));
  }, 60000);

  afterAll(async () => {
    await server?.close();
    await rm(root, { recursive: true, force: true });
  });

  it("renders Server and Client Components that import a CommonJS package from node_modules", async () => {
    const { res, html } = await fetchHtml(baseUrl, "/");
    expect(res.status).toBe(200);
    expect(visibleTextByTestId(html, "cjs-server")).toBe("from-cjs-package");
    expect(visibleTextByTestId(html, "cjs-client")).toBe("from-cjs-package");
  });
});

// Ported from Next.js: test/e2e/app-dir/client-module-with-package-type/index.test.ts
// https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/client-module-with-package-type/index.test.ts
const CONDITIONAL_EXPORT_CASES = [
  ["/import-cjs", "lib-cjs", "esm"],
  ["/require-cjs", "lib-cjs", "cjs"],
  ["/import-esm", "lib-esm", "esm"],
  ["/require-esm", "lib-esm", "cjs"],
] as const;

async function expectConditionalExport(
  baseUrl: string,
  route: string,
  label: string,
  expected: string,
): Promise<void> {
  const { res, html } = await fetchHtml(baseUrl, route);
  expect(res.status).toBe(200);
  expect(visibleTextByTestId(html, "conditional-result")).toBe(`${label}: ${expected}`);
}

describe("conditional package exports", () => {
  let root: string;
  let server: ViteDevServer;
  let devBaseUrl: string;
  let prodServer: Server;
  let prodBaseUrl: string;
  let buildOutDir: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(import.meta.dirname, ".require-condition-"));
    await Promise.all([
      writeFixtureFile(root, "package.json", JSON.stringify({ private: true, type: "module" })),
      writeFixtureFile(
        root,
        "app/layout.tsx",
        `export default function Layout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }`,
      ),
      writeFixtureFile(
        root,
        "node_modules/lib-cjs/package.json",
        JSON.stringify({
          name: "lib-cjs",
          type: "commonjs",
          exports: { ".": { import: "./index.mjs", default: "./index.js" } },
        }),
      ),
      writeFixtureFile(
        root,
        "node_modules/lib-cjs/index.mjs",
        `"use client"; export default () => "esm";`,
      ),
      writeFixtureFile(
        root,
        "node_modules/lib-cjs/index.js",
        `"use client"; module.exports = () => "cjs";`,
      ),
      writeFixtureFile(
        root,
        "node_modules/lib-esm/package.json",
        JSON.stringify({
          name: "lib-esm",
          type: "module",
          exports: { ".": { require: "./index.cjs", default: "./index.js" } },
        }),
      ),
      writeFixtureFile(
        root,
        "node_modules/lib-esm/index.js",
        `"use client"; export default () => "esm";`,
      ),
      writeFixtureFile(
        root,
        "node_modules/lib-esm/index.cjs",
        `"use client"; module.exports = () => "cjs";`,
      ),
      ...[
        ["import-cjs", `import Library from "lib-cjs";`, "lib-cjs"],
        ["require-cjs", `const Library = require("lib-cjs");`, "lib-cjs"],
        ["import-esm", `import Library from "lib-esm";`, "lib-esm"],
        ["require-esm", `const Library = require("lib-esm");`, "lib-esm"],
      ].map(([route, declaration, label]) =>
        writeFixtureFile(
          root,
          `app/${route}/page.tsx`,
          `${declaration}\nexport default function Page() { return <p data-testid="conditional-result">${label}: <Library /></p>; }`,
        ),
      ),
    ]);
    ({ server, baseUrl: devBaseUrl } = await startFixtureServer(root));

    const rscBundlePath = await buildAppFixture(root);
    buildOutDir = path.dirname(path.dirname(rscBundlePath));
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server: prodServer } = await startProdServer({
      port: 0,
      outDir: buildOutDir,
      noCompression: true,
      silent: true,
    }));
    const address = prodServer.address();
    if (!address || typeof address === "string") {
      throw new Error("Production server did not bind");
    }
    prodBaseUrl = `http://localhost:${address.port}`;
  }, 120000);

  afterAll(async () => {
    await server?.close();
    await new Promise<void>((resolve, reject) => {
      if (!prodServer) return resolve();
      prodServer.close((error) => (error ? reject(error) : resolve()));
    });
    await rm(buildOutDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });

  it.each(CONDITIONAL_EXPORT_CASES)(
    "renders %s from the correct export condition in dev",
    async (route, label, expected) => {
      await expectConditionalExport(devBaseUrl, route, label, expected);
    },
  );

  it.each(CONDITIONAL_EXPORT_CASES)(
    "renders %s from the correct export condition in production",
    async (route, label, expected) => {
      await expectConditionalExport(prodBaseUrl, route, label, expected);
    },
  );
});

// Regression for #237. TypeScript compiles `import Script from "next/script"`
// in a CommonJS package (next-runtime-env, for one) to
// `__importDefault(require("next/script"))`, which only unwraps `.default`
// when the required module says `__esModule`. Next.js's client module proxy
// answers `__esModule: true`, and so does Rolldown's ESM-to-CJS interop in
// our production build, so dev must hand the same shape to the require().
describe("CJS __importDefault(require()) of an ESM module", () => {
  let root: string;
  let devHtml: Awaited<ReturnType<typeof fetchHtml>>;
  let prodServer: Server;
  let prodBaseUrl: string;
  let buildOutDir: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(import.meta.dirname, ".cjs-import-default-"));
    await Promise.all([
      writeFixtureFile(root, "package.json", JSON.stringify({ private: true, type: "module" })),
      writeFixtureFile(
        root,
        "app/layout.tsx",
        `import { InlineScript } from "cjs-next-script-lib";
export default function Layout({ children }: { children: React.ReactNode }) {
  return <html><head><InlineScript value="ok" /></head><body>{children}</body></html>;
}`,
      ),
      writeFixtureFile(
        root,
        "app/page.tsx",
        `export default function Page() { return <p data-testid="cjs-import-default">page</p>; }`,
      ),
      writeFixtureFile(
        root,
        "node_modules/cjs-next-script-lib/package.json",
        JSON.stringify({ name: "cjs-next-script-lib", main: "index.js" }),
      ),
      // Same shape as next-runtime-env@3.3.0 build/script/env-script.js.
      writeFixtureFile(
        root,
        "node_modules/cjs-next-script-lib/index.js",
        `"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
  return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.InlineScript = void 0;
const jsx_runtime_1 = require("react/jsx-runtime");
const script_1 = __importDefault(require("next/script"));
const InlineScript = ({ value }) => (0, jsx_runtime_1.jsx)(script_1.default, {
  id: "cjs-next-script",
  strategy: "beforeInteractive",
  dangerouslySetInnerHTML: { __html: "window.__CJS_NEXT_SCRIPT = " + JSON.stringify(value) },
});
exports.InlineScript = InlineScript;
`,
      ),
    ]);
    // Fetch the dev page before building: the build sets NODE_ENV to
    // "production" for the rest of the process, and the dev server would then
    // pair React's development build with react-dom's production renderer.
    const dev = await startFixtureServer(root);
    try {
      devHtml = await fetchHtml(dev.baseUrl, "/");
    } finally {
      await dev.server.close();
    }

    const rscBundlePath = await buildAppFixture(root);
    buildOutDir = path.dirname(path.dirname(rscBundlePath));
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server: prodServer } = await startProdServer({
      port: 0,
      outDir: buildOutDir,
      noCompression: true,
      silent: true,
    }));
    const address = prodServer.address();
    if (!address || typeof address === "string") {
      throw new Error("Production server did not bind");
    }
    prodBaseUrl = `http://localhost:${address.port}`;
  }, 120000);

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      if (!prodServer) return resolve();
      prodServer.close((error) => (error ? reject(error) : resolve()));
    });
    await rm(buildOutDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });

  it.each([
    ["dev", () => Promise.resolve(devHtml)],
    ["production", () => fetchHtml(prodBaseUrl, "/")],
  ])("renders next/script as the default export in %s", async (_mode, load) => {
    const { res, html } = await load();
    expect(res.status).toBe(200);
    expect(visibleTextByTestId(html, "cjs-import-default")).toBe("page");
    expect(html).toContain("cjs-next-script");
    // The beforeInteractive script carries its body as a JSON string.
    expect(html).toMatch(/window\.__CJS_NEXT_SCRIPT = (?:"ok"|\\"ok\\")/);
  });
});
