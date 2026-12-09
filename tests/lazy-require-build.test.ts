/**
 * `require()` inside a function stays lazy in a production build, as webpack
 * and Turbopack keep it.
 *
 * Ported from Next.js: test/e2e/app-dir/non-root-project-monorepo
 * (apps/web/app/source-maps-{rsc,ssr,client}/page.tsx), where a page requires
 * `../separate-file` (which throws when it runs) from a function it only calls
 * in development. vite-plugin-commonjs hoisted that call into a static import,
 * so the module threw as soon as the page was imported and the build's
 * prerender failed with "Error: Expected error".
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  LAZY_REQUIRE_PLACEHOLDER,
  maskFunctionScopedRequires,
  restoreFunctionScopedRequires,
} from "../packages/vinext/src/plugins/lazy-require.js";

const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");

describe("maskFunctionScopedRequires", () => {
  it("masks literal require() calls inside functions only", () => {
    const code = `const top = require("./top");
function load() { return require("./nested"); }
const arrow = () => require(\`./template\`);
class Box { open() { return require("./method"); } }
function dynamic(name) { return require(name); }
`;
    const masked = maskFunctionScopedRequires(code, "/app/page.js");
    expect(masked).not.toBeNull();
    expect(masked).toContain('const top = require("./top");');
    expect(masked).toContain(`return ${LAZY_REQUIRE_PLACEHOLDER}("./nested")`);
    expect(masked).toContain(`=> ${LAZY_REQUIRE_PLACEHOLDER}(\`./template\`)`);
    expect(masked).toContain(`return ${LAZY_REQUIRE_PLACEHOLDER}("./method")`);
    // A dynamic require is left to vite-plugin-commonjs's dynamic handling.
    expect(masked).toContain("return require(name);");
    // Same length, so source map positions computed on the masked code hold.
    expect(masked).toHaveLength(code.length);
    expect(restoreFunctionScopedRequires(masked!)).toBe(code);
  });

  it("leaves code without a function-scoped require alone", () => {
    expect(maskFunctionScopedRequires(`const a = require("./a");\n`, "/a.js")).toBeNull();
    expect(maskFunctionScopedRequires(`export const a = 1;\n`, "/a.js")).toBeNull();
  });
});

describe("require() inside a function in a production build", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  it("does not run the required module at import, and runs it when called", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-lazy-require-"));
    roots.push(root);
    fs.symlinkSync(ROOT_NODE_MODULES, path.join(root, "node_modules"), "junction");
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ type: "module" }),
      "app/layout.js": `export default function Layout({ children }) {
  return <html><body>{children}</body></html>;
}
`,
      "app/throws.js": `throw new Error("lazy-require: evaluated at import");\n`,
      "app/value.js": `export const value = "required-when-called";\n`,
      "app/page.js": `function innerFunction() {
  innerArrowFunction();
}
const innerArrowFunction = () => {
  require("./throws");
};
function readValue() {
  return require("./value").value;
}
export default function Page() {
  if (process.env.NODE_ENV === "development") innerFunction();
  return <p data-testid="rsc">{readValue()}</p>;
}
`,
      "app/client/page.js": `"use client";
import { useEffect } from "react";
export default function Page() {
  useEffect(function effectCallback() {
    if (window.__never) require("../throws");
  });
  return <p data-testid="client">client page</p>;
}
`,
    };
    for (const [file, code] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), code);
    }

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
      const home = await fetch(`http://127.0.0.1:${port}/`);
      const homeHtml = await home.text();
      expect(home.status).toBe(200);
      expect(homeHtml).toContain("required-when-called");
      const client = await fetch(`http://127.0.0.1:${port}/client`);
      expect(client.status).toBe(200);
      expect(await client.text()).toContain("client page");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 300_000);
});
