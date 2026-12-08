/**
 * vinext runs the loaders a next.config `webpack()` callback adds to
 * `module.rules`, through the same loader runner as `turbopack.rules`, when
 * the config has no Turbopack config (the `next build --webpack` case).
 *
 * Ported from cloudflare/vinext#2348, whose App Router case is Next.js's
 * test/e2e/app-dir/webpack-loader-set-environment-variable (v16.4.6):
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/webpack-loader-set-environment-variable/webpack-loader-set-environment-variable.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";

function readJavaScript(dir: string): string {
  let source = "";
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) source += readJavaScript(entryPath);
    else if (/\.m?js$/.test(entry.name)) source += fs.readFileSync(entryPath, "utf8");
  }
  return source;
}

function write(root: string, file: string, source: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), source);
}

describe("webpack() module.rules loaders in a production build", () => {
  let root = "";
  let serverSource = "";
  let clientSource = "";
  let previousEnv: string | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-webpack-loader-rules-"));
    previousEnv = process.env.TEST_THIS_THING;
    delete process.env.TEST_THIS_THING;
    fs.symlinkSync(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(root, "node_modules"),
    );
    write(
      root,
      "loaders/svg-loader.cjs",
      `module.exports = function () {
        if (this.resourcePath) process.env.TEST_THIS_THING = "def";
        return 'export default () => "The svg rendered"';
      };`,
    );
    write(
      root,
      "loaders/client-loader.cjs",
      `module.exports = () => 'export default "client-loader-output"';`,
    );
    write(
      root,
      "loaders/server-loader.cjs",
      `module.exports = () => 'export default "server-loader-output"';`,
    );
    write(
      root,
      "loaders/query-loader.cjs",
      `module.exports = function () { return 'export default ' + JSON.stringify("query:" + this.resourceQuery); };`,
    );
    write(
      root,
      "next.config.cjs",
      `const { join } = require("node:path");
      module.exports = {
        webpack(config, { isServer }) {
          // SVGR-style: only for imports from scripts.
          config.module.rules.push({
            test: /\\.svg$/,
            issuer: /\\.[jt]sx?$/,
            use: [join(__dirname, "loaders/svg-loader.cjs")],
          });
          config.module.rules.push({
            test: /\\.txt$/,
            use: [join(__dirname, isServer ? "loaders/server-loader.cjs" : "loaders/client-loader.cjs")],
          });
          config.module.rules.push({
            test: /\\.data$/,
            resourceQuery: /flavor/,
            use: [join(__dirname, "loaders/query-loader.cjs")],
          });
          return config;
        },
      };`,
    );
    write(
      root,
      "app/layout.tsx",
      `export default function Layout({ children }) { return <html><body>{children}</body></html> }`,
    );
    write(
      root,
      "app/client.tsx",
      `"use client"; import value from "./value.txt"; export default function Client() { return <p id="client">{value}</p> }`,
    );
    write(
      root,
      "app/page.tsx",
      `import Svg from "./next.svg";
      import Client from "./client";
      import value from "./value.txt";
      import raw from "./value.txt?raw";
      import flavored from "./value.data?flavor=mint";
      export default function Page() {
        return <>
          <p>hello world</p>
          <div id="the-svg"><Svg /></div>
          <p id="server">{value}</p>
          <p id="raw">{raw}</p>
          <p id="flavored">{flavored}</p>
          <Client />
        </>;
      }`,
    );
    write(root, "app/next.svg", `<svg xmlns="http://www.w3.org/2000/svg" />`);
    write(root, "app/value.txt", "raw text from vite");
    write(root, "app/value.data", "data");

    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [
        vinext({
          appDir: root,
          rscOutDir: path.join(root, "dist/server"),
          ssrOutDir: path.join(root, "dist/server/ssr"),
          clientOutDir: path.join(root, "dist/client"),
        }),
      ],
    });
    await builder.buildApp();
    serverSource = readJavaScript(path.join(root, "dist/server"));
    clientSource = readJavaScript(path.join(root, "dist/client"));
  }, 120_000);

  afterAll(() => {
    if (previousEnv === undefined) delete process.env.TEST_THIS_THING;
    else process.env.TEST_THIS_THING = previousEnv;
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it("applies a matching loader to an image instead of the static image import", () => {
    expect(serverSource).toContain("The svg rendered");
    expect(process.env.TEST_THIS_THING).toBe("def");
  });

  it("keeps the client and the server rules to their environments", () => {
    expect(serverSource).toContain("server-loader-output");
    expect(serverSource).not.toContain("client-loader-output");
    expect(clientSource).toContain("client-loader-output");
    expect(clientSource).not.toContain("server-loader-output");
  });

  it("leaves Vite's ?raw to Vite unless a rule asks for the query", () => {
    expect(serverSource).toContain("raw text from vite");
    expect(serverSource).toContain("query:?flavor=mint");
  });
});
