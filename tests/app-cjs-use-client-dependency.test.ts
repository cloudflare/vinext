/**
 * "use client" modules compiled to CommonJS inside a dependency
 * (cloudflare/vinext#237).
 *
 * `next-runtime-env` ships tsc output: a Server Component (`PublicEnvProvider`)
 * requires a `"use client"` CommonJS module (`EnvProvider`) and renders it.
 * Next.js turns that module into a client reference. vinext rendered
 * `undefined` there, because the RSC transform only read ESM exports.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  collectCommonJsExports,
  createCommonJsClientStub,
  packageSpecifierFor,
  readCommonJsClientExportNames,
} from "../packages/vinext/src/plugins/cjs-use-client.js";
import { parseProgram } from "../packages/vinext/src/plugins/ast-utils.js";
import { startFixtureServer } from "./helpers.js";

const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");

/** A project whose node_modules is the workspace's plus one local package. */
function createProjectWithPackage(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-cjs-use-client-"));
  const nodeModules = path.join(root, "node_modules");
  fs.mkdirSync(nodeModules);
  for (const entry of fs.readdirSync(ROOT_NODE_MODULES)) {
    if (entry.startsWith(".")) continue;
    if (entry.startsWith("@")) {
      fs.mkdirSync(path.join(nodeModules, entry));
      for (const scoped of fs.readdirSync(path.join(ROOT_NODE_MODULES, entry))) {
        fs.symlinkSync(
          path.join(ROOT_NODE_MODULES, entry, scoped),
          path.join(nodeModules, entry, scoped),
        );
      }
    } else {
      fs.symlinkSync(path.join(ROOT_NODE_MODULES, entry), path.join(nodeModules, entry));
    }
  }
  for (const [file, code] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), code);
  }
  return root;
}

// tsc's CommonJS output for next-runtime-env's provider, trimmed.
const RUNTIME_ENV_PACKAGE = {
  "node_modules/runtime-env-cjs/package.json": JSON.stringify({
    name: "runtime-env-cjs",
    main: "index.js",
  }),
  "node_modules/runtime-env-cjs/index.js": `"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) { if (k2 === undefined) k2 = k; Object.defineProperty(o, k2, { enumerable: true, get: function() { return m[k]; } }); }) : (function(o, m, k, k2) { if (k2 === undefined) k2 = k; o[k2] = m[k]; }));
var __exportStar = (this && this.__exportStar) || function(m, exports) { for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(exports, p)) __createBinding(exports, m, p); };
Object.defineProperty(exports, "__esModule", { value: true });
__exportStar(require("./public-env-provider"), exports);
__exportStar(require("./env-provider"), exports);
`,
  "node_modules/runtime-env-cjs/public-env-provider.js": `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PublicEnvProvider = void 0;
const jsx_runtime_1 = require("react/jsx-runtime");
const env_provider_1 = require("./env-provider");
const PublicEnvProvider = ({ children }) => (0, jsx_runtime_1.jsx)(env_provider_1.EnvProvider, { env: { API: "https://api.example" }, children });
exports.PublicEnvProvider = PublicEnvProvider;
`,
  "node_modules/runtime-env-cjs/env-provider.js": `"use client";
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.EnvProvider = void 0;
const jsx_runtime_1 = require("react/jsx-runtime");
const EnvProvider = ({ children, env }) => (0, jsx_runtime_1.jsxs)("div", { "data-env": env.API, children });
exports.EnvProvider = EnvProvider;
`,
  "package.json": JSON.stringify({ name: "cjs-use-client-app", type: "module" }),
  "app/layout.tsx": `import { PublicEnvProvider } from "runtime-env-cjs";
export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body><PublicEnvProvider>{children}</PublicEnvProvider></body></html>;
}`,
  "app/page.tsx": "export default function Page() { return <p>page</p>; }",
};

describe("collectCommonJsExports", () => {
  const exportsOf = (code: string) => {
    const found = collectCommonJsExports(parseProgram(code, { sourceType: "script" }));
    return { names: [...found.names].sort(), reexports: found.reexports };
  };

  it("reads tsc, Babel and esbuild export shapes", () => {
    expect(
      exportsOf(`exports.b = exports.a = void 0; exports.a = 1; exports["c-d"] = 2;
Object.defineProperty(exports, "__esModule", { value: true });
Object.defineProperty(exports, "e", { enumerable: true, get: () => 1 });
module.exports.f = 3;`).names,
    ).toEqual(["a", "b", "c-d", "e", "f"]);
    expect(exportsOf("module.exports = { g, h: 1 };").names).toEqual(["g", "h"]);
    expect(
      exportsOf(`var x_exports = {}; __export(x_exports, { i: () => i, j: () => j });
module.exports = __toCommonJS(x_exports);`).names,
    ).toEqual(["i", "j"]);
    expect(exportsOf("module.exports = function Widget() {};").names).toEqual(["default"]);
  });

  it("reads re-exports through tsc, tslib, esbuild and Babel helpers", () => {
    expect(
      exportsOf(`__exportStar(require("./a"), exports);
tslib_1.__exportStar(require("./b"), exports);
__reExport(x_exports, require("./c"), module.exports);
var _d = require("./d");
Object.keys(_d).forEach(function (key) { exports[key] = _d[key]; });
module.exports = require("./e");`).reexports,
    ).toEqual(["./a", "./b", "./c", "./d", "./e"]);
  });
});

describe("readCommonJsClientExportNames", () => {
  it("only reads CommonJS modules whose prologue says use client", () => {
    expect(
      readCommonJsClientExportNames("/x.js", `"use client";\n"use strict";\nexports.A = 1;`),
    ).toEqual(["A"]);
    expect(readCommonJsClientExportNames("/x.js", `"use strict";\nexports.A = 1;`)).toBeNull();
    expect(readCommonJsClientExportNames("/x.js", `"use client";\nexport const A = 1;`)).toBeNull();
  });

  it("follows relative re-exports without taking their default", () => {
    const root = createProjectWithPackage({
      "node_modules/reexporting/package.json": JSON.stringify({ name: "reexporting" }),
      "node_modules/reexporting/index.js": `"use client";\n__exportStar(require("./parts"), exports);`,
      "node_modules/reexporting/parts.js": `exports.Part = 1; exports.default = 2;`,
    });
    try {
      const file = path.join(root, "node_modules/reexporting/index.js");
      expect(readCommonJsClientExportNames(file, fs.readFileSync(file, "utf8"))).toEqual(["Part"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("createCommonJsClientStub", () => {
  it("declares each name for plugin-rsc to turn into a client reference", () => {
    expect(createCommonJsClientStub(["EnvProvider", "default", "not-an-id"])).toBe(
      `"use client";\nexport const EnvProvider = undefined;\nexport default undefined;\n`,
    );
  });
});

describe("packageSpecifierFor", () => {
  it("uses the deep path unless the package's exports map hides it", () => {
    const root = createProjectWithPackage({
      "node_modules/open-pkg/package.json": JSON.stringify({ name: "open-pkg", main: "index.js" }),
      "node_modules/open-pkg/index.js": "",
      "node_modules/open-pkg/lib/client.js": "",
      "node_modules/closed-pkg/package.json": JSON.stringify({
        name: "closed-pkg",
        exports: { ".": "./index.js" },
      }),
      "node_modules/closed-pkg/index.js": "",
      "node_modules/closed-pkg/lib/client.js": "",
    });
    try {
      expect(
        packageSpecifierFor(
          fs.realpathSync(path.join(root, "node_modules/open-pkg/lib/client.js")),
        ),
      ).toBe("open-pkg/lib/client.js");
      expect(
        packageSpecifierFor(
          fs.realpathSync(path.join(root, "node_modules/closed-pkg/lib/client.js")),
        ),
      ).toBe("closed-pkg");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a use client CommonJS module rendered by a Server Component", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  it("renders as a client reference in dev, and the browser proxy imports it through the package", async () => {
    const root = createProjectWithPackage(RUNTIME_ENV_PACKAGE);
    roots.push(root);
    const { server, baseUrl } = await startFixtureServer(root);
    try {
      const response = await fetch(`${baseUrl}/`);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('data-env="https://api.example"');

      const flight = await (await fetch(`${baseUrl}/?_rsc=t`, { headers: { RSC: "1" } })).text();
      const proxyId = flight.match(
        /"(\/@id\/__x00__virtual:vite-rsc\/client-in-server-package-proxy\/[^"$]+env-provider\.js)/,
      )?.[1];
      expect(proxyId).toBeDefined();
      const proxy = await (await fetch(`${baseUrl}${proxyId}`)).text();
      expect(proxy).toContain("/node_modules/.vite/deps/");
      expect(proxy).toContain("export { EnvProvider }");
    } finally {
      await server.close();
    }
  }, 120_000);

  it("renders as a client reference in a production build", async () => {
    const root = createProjectWithPackage(RUNTIME_ENV_PACKAGE);
    roots.push(root);
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      logLevel: "silent",
    });
    await builder.buildApp();
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir: path.join(root, "dist"),
      noCompression: true,
      silent: true,
    });
    try {
      const { port } = server.address() as { port: number };
      const response = await fetch(`http://127.0.0.1:${port}/`);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('data-env="https://api.example"');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 300_000);
});
