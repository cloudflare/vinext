/**
 * Default imports of CommonJS modules that set `__esModule`
 * (cloudflare/vinext#1221).
 *
 * `use-media` sets `exports.__esModule` and defines `default` with a getter.
 * `react-player` exports `module.exports = { __esModule: true, default: Player }`.
 * Under Next.js (Turbopack's `interopEsm`), `import X from "pkg"` is
 * `exports.default`. vinext handed the app `module.exports` itself:
 * - in production when the app's package.json says `"type": "module"`
 *   (Rolldown's Node interop);
 * - in the browser in dev for the same apps (Vite 8's interop);
 * - in the dev SSR/RSC module runners (plugin-rsc's CommonJS transform).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createBuilder } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  CJS_DEFAULT_HELPER,
  CJS_NAMESPACE_HELPER,
  collectCandidates,
  needsCommonJsDefaultInterop,
  rewriteCommonJsDefaultImports,
} from "../packages/vinext/src/plugins/cjs-default-import-interop.js";
import { parseProgram } from "../packages/vinext/src/plugins/ast-utils.js";
import { startFixtureServer } from "./helpers.js";

const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");

/** A project whose node_modules is the workspace's plus its own packages. */
function createProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-cjs-default-interop-"));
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

// use-media@1.5.0 and react-player@2.16.1, trimmed to their export shapes.
const PACKAGES: Record<string, string> = {
  "node_modules/use-media-cjs/package.json": JSON.stringify({
    name: "use-media-cjs",
    main: "lib/index.js",
    peerDependencies: { react: "*" },
  }),
  "node_modules/use-media-cjs/lib/index.js": `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.useMedia = exports.default = void 0;
var useMedia_1 = require("./useMedia");
Object.defineProperty(exports, "default", { enumerable: true, get: function () { return useMedia_1.default; } });
Object.defineProperty(exports, "useMedia", { enumerable: true, get: function () { return useMedia_1.useMedia; } });
`,
  "node_modules/use-media-cjs/lib/useMedia.js": `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
var react_1 = require("react");
function useMedia(query) { return react_1.useState(query.maxWidth > 0)[0]; }
exports.useMedia = useMedia;
exports.default = useMedia;
`,
  "node_modules/player-cjs/package.json": JSON.stringify({
    name: "player-cjs",
    main: "lib/index.js",
    peerDependencies: { react: "*" },
  }),
  "node_modules/player-cjs/lib/index.js": `"use strict";
var react = require("react");
function Player(props) { return react.createElement("span", { className: "player" }, "player:" + props.url); }
Player.canPlay = function (url) { return url.startsWith("https://"); };
module.exports = { __esModule: true, default: Player };
`,
  "package.json": JSON.stringify({ name: "cjs-default-interop-app", type: "module" }),
  "app/layout.tsx": `export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}`,
  "app/reexport.ts": `export { default as ReexportedPlayer } from "player-cjs";\n`,
  "app/client.tsx": `"use client";
import useMedia from "use-media-cjs";
import Player from "player-cjs";
import { ReexportedPlayer } from "./reexport";
export function Client() {
  const wide = useMedia({ maxWidth: 767 });
  return (
    <div>
      <p id="kinds">{[typeof useMedia, typeof Player, typeof (Player as { canPlay?: unknown }).canPlay, typeof ReexportedPlayer, String(wide)].join("|")}</p>
      <Player url="https://example.com/a.mp4" />
    </div>
  );
}`,
  "app/page.tsx": `import { Client } from "./client";
export default function Page() { return <Client />; }`,
};

const EXPECTED_KINDS = '<p id="kinds">function|function|function|function|true</p>';

// The helpers ship as source text injected into transformed modules, so the
// tests evaluate that exact text.
function runHelperSource(source: string, ns: unknown): unknown {
  return vm.runInNewContext(`${CJS_DEFAULT_HELPER}\n${CJS_NAMESPACE_HELPER}\n${source}`, { ns });
}

function evaluateHelper(ns: unknown): unknown {
  return runHelperSource("__vinext_cjs_default__(ns);", ns);
}

describe("CJS_DEFAULT_HELPER", () => {
  it("reads the default the way Turbopack's interopEsm does", () => {
    const Player = () => null;
    // Node's interop (Rolldown's node mode, Vite 8, plugin-rsc): default is module.exports.
    expect(evaluateHelper({ default: { __esModule: true, default: Player } })).toBe(Player);
    // The bundler already picked exports.default.
    expect(evaluateHelper({ default: Player })).toBe(Player);
    // No __esModule, or no own default: module.exports stays the default.
    const plain = { default: 1 };
    expect(evaluateHelper({ default: plain })).toBe(plain);
    const flaggedOnly = { __esModule: true };
    expect(evaluateHelper({ default: flaggedOnly })).toBe(flaggedOnly);
    expect(evaluateHelper({ default: null })).toBeNull();
  });

  it("gives a dynamic import a namespace with that default and the other exports", () => {
    const Player = () => null;
    const raw = { __esModule: true, default: Player, extra: 1 };
    const ns = runHelperSource("__vinext_cjs_namespace__(ns);", { default: raw, extra: 1 }) as {
      default: unknown;
      extra: unknown;
    };
    expect(ns.default).toBe(Player);
    expect(ns.extra).toBe(1);
  });
});

describe("rewriteCommonJsDefaultImports", () => {
  const rewrite = (code: string) => {
    const program = parseProgram(code);
    return rewriteCommonJsDefaultImports(code, program, collectCandidates(program))!.toString();
  };

  it("binds the default from a namespace import, after the directive prologue", () => {
    const output = rewrite(
      `"use client";\nimport Player, { canPlay } from "player-cjs";\nexport const x = Player;\n`,
    );
    expect(output.startsWith('"use client";\n')).toBe(true);
    expect(output).toContain('import * as __vinext_cjs_ns_0 from "player-cjs";');
    expect(output).toContain('import { canPlay } from "player-cjs";');
    expect(output).toContain("const Player = __vinext_cjs_default__(__vinext_cjs_ns_0);");
    expect(output.indexOf("const Player")).toBeLessThan(output.indexOf("export const x"));
  });

  it("reuses an existing namespace import", () => {
    expect(rewrite(`import Player, * as ns from "player-cjs";\n`)).toContain(
      "const Player = __vinext_cjs_default__(ns);",
    );
  });

  it("rewrites default re-exports and keeps the other names", () => {
    const output = rewrite(`export { default, default as Player, canPlay } from "player-cjs";\n`);
    expect(output).toContain('export { canPlay } from "player-cjs";');
    expect(output).toContain(
      "export { __vinext_cjs_default_0 as default, __vinext_cjs_default_0 as Player };",
    );
  });

  it("wraps a dynamic import's namespace", () => {
    expect(rewrite(`const load = () => import("player-cjs");\n`)).toContain(
      'import("player-cjs").then(__vinext_cjs_namespace__)',
    );
  });
});

describe("needsCommonJsDefaultInterop", () => {
  it("is true only for CommonJS that sets __esModule, through forwarding entries", () => {
    const root = createProject({
      "node_modules/flagged/package.json": JSON.stringify({ name: "flagged" }),
      "node_modules/flagged/index.js": `"use strict";\nexports.__esModule = true;\nexports.default = 1;\n`,
      "node_modules/plain/package.json": JSON.stringify({ name: "plain" }),
      "node_modules/plain/index.js": `module.exports = function plain() {};\n`,
      "node_modules/forward/package.json": JSON.stringify({ name: "forward" }),
      "node_modules/forward/index.js": `if (process.env.NODE_ENV === "production") module.exports = require("./dist/prod.js");\nelse module.exports = require("./dist/dev.js");\n`,
      "node_modules/forward/dist/prod.js": `Object.defineProperty(exports, "__esModule", { value: true });\nexports.default = 1;\n`,
      "node_modules/forward/dist/dev.js": `Object.defineProperty(exports, "__esModule", { value: true });\nexports.default = 1;\n`,
      "node_modules/esm-js/package.json": JSON.stringify({ name: "esm-js" }),
      "node_modules/esm-js/index.js": `export const __esModule = true;\nexport default 1;\n`,
      "node_modules/typed-module/package.json": JSON.stringify({
        name: "typed-module",
        type: "module",
      }),
      "node_modules/typed-module/index.js": `exports.__esModule = true;\n`,
      "node_modules/explicit/package.json": JSON.stringify({ name: "explicit", type: "module" }),
      "node_modules/explicit/index.cjs": `exports.__esModule = true;\nexports.default = 1;\n`,
    });
    try {
      const file = (name: string) => path.join(root, "node_modules", name);
      expect(needsCommonJsDefaultInterop(file("flagged/index.js"))).toBe(true);
      expect(needsCommonJsDefaultInterop(file("forward/index.js"))).toBe(true);
      expect(needsCommonJsDefaultInterop(file("explicit/index.cjs"))).toBe(true);
      expect(needsCommonJsDefaultInterop(file("plain/index.js"))).toBe(false);
      expect(needsCommonJsDefaultInterop(file("esm-js/index.js"))).toBe(false);
      expect(needsCommonJsDefaultInterop(file("typed-module/index.js"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('default imports of __esModule CommonJS in a "type": "module" app', () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  it("render the default export in dev, and the browser module reads it the same way", async () => {
    const root = createProject(PACKAGES);
    roots.push(root);
    const { server, baseUrl } = await startFixtureServer(root);
    try {
      const response = await fetch(`${baseUrl}/`);
      const html = await response.text();
      expect(response.status).toBe(200);
      expect(html).toContain(EXPECTED_KINDS);
      expect(html).toContain("player:https://example.com/a.mp4");
      // Vite 8's own interop gives the browser module.exports here.
      const browserModule = await (await fetch(`${baseUrl}/app/client.tsx`)).text();
      expect(browserModule).toContain("const useMedia = __vinext_cjs_default__(");
      expect(browserModule).toContain("const Player = __vinext_cjs_default__(");
    } finally {
      await server.close();
    }
  }, 120_000);

  it("render the default export in a production build", async () => {
    const root = createProject(PACKAGES);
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
      const html = await response.text();
      expect(response.status).toBe(200);
      expect(html).toContain(EXPECTED_KINDS);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 300_000);
});
