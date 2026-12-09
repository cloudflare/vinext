/**
 * cloudflare/vinext#1506: a project Babel config compiles project files, as in
 * Next.js. Ported from Next.js test/e2e/babel (a Flow page under `.babelrc`
 * with `next/babel` + `@babel/preset-flow`), plus the config precedence,
 * transpilePackages, externalDir and forceSwcTransforms cases of community PR
 * cloudflare/vinext#2360.
 *
 * The repo doesn't install @babel/preset-flow, so the Flow fixture uses a
 * local preset that enables the Flow parser and strips the type syntax the
 * fixture uses. @babel/core comes from the repo's `next` (its compiled copy),
 * the fallback vinext uses when the project doesn't install @babel/core.
 */
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { build } from "vite";
import { describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  isViteSpecialQuery,
  nextBabelSyntaxPreset,
  rewriteNextBabelPreset,
} from "../packages/vinext/src/plugins/babel-config.js";

const FLOW_STRIP_PRESET = `module.exports = function flowStripPreset() {
  return {
    plugins: [
      {
        manipulateOptions(opts, parserOpts) {
          const plugins = parserOpts.plugins;
          if (!plugins.some((p) => (Array.isArray(p) ? p[0] : p) === "typescript")) {
            plugins.push("flow");
          }
        },
        visitor: {
          TypeAlias(path) { path.remove(); },
          TypeAnnotation(path) { path.remove(); },
          TypeParameterInstantiation(path) { path.remove(); },
          TypeParameterDeclaration(path) { path.remove(); },
        },
      },
    ],
  };
};
`;

async function buildFixture(root: string): Promise<string> {
  const outDir = path.join(root, "dist", "server");
  await build({
    root,
    configFile: false,
    plugins: [vinext()],
    logLevel: "silent",
    build: { outDir, ssr: "virtual:vinext-server-entry" },
  });
  const files = await fsp.readdir(outDir);
  return (
    await Promise.all(
      files
        .filter((file) => /\.[cm]?js$/.test(file))
        .map((file) => fsp.readFile(path.join(outDir, file), "utf8")),
    )
  ).join("\n");
}

async function setupFixture(root: string): Promise<void> {
  await fsp.mkdir(root, { recursive: true });
  await fsp.symlink(
    path.resolve(import.meta.dirname, "../node_modules"),
    path.join(root, "node_modules"),
    "junction",
  );
  await fsp.mkdir(path.join(root, "pages"), { recursive: true });
}

describe("project Babel config", () => {
  it("compiles a Flow page with next/babel + a Flow preset (Next.js test/e2e/babel)", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-babel-flow-"));
    try {
      await setupFixture(root);
      await fsp.writeFile(
        path.join(root, ".babelrc"),
        JSON.stringify({ presets: ["next/babel", "./flow-strip-preset.cjs"] }),
      );
      await fsp.writeFile(path.join(root, "flow-strip-preset.cjs"), FLOW_STRIP_PRESET);
      await fsp.mkdir(path.join(root, "lib"));
      await fsp.writeFile(
        path.join(root, "lib", "mycomponent.js"),
        `// @flow
// This page is written in flowtype to test Babel's functionality
import { React } from '../namespace-exported-react'

type Props = {}

export default class MyComponent extends React.Component<Props> {
  render() {
    return <div id="text">Test Babel</div>
  }
}
`,
      );
      await fsp.writeFile(
        path.join(root, "namespace-exported-react.js"),
        `export * as React from 'react'\n`,
      );
      await fsp.writeFile(
        path.join(root, "pages", "index.js"),
        `import MyComponent from '../lib/mycomponent'
import { React } from '../namespace-exported-react'

export default function App() {
  return <MyComponent />
}
`,
      );

      const output = await buildFixture(root);
      expect(output).toContain("Test Babel");
      expect(output).not.toContain("type Props");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("applies the config to project files, transpilePackages and external sources", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-babel-config-"));
    const sentinelPlugin = `module.exports = function () {
  return { visitor: { StringLiteral(path) {
    if (path.node.value === "BABEL_CONFIG_BEFORE") path.node.value = "BABEL_CONFIG_AFTER";
    if (path.node.value === "PACKAGE_BABEL_BEFORE") path.node.value = "PACKAGE_BABEL_AFTER";
  } } };
};\n`;
    const writeConfig = async (root: string, plugins: string[] = []) => {
      await fsp.writeFile(path.join(root, "replace-babel-sentinel.cjs"), sentinelPlugin);
      await fsp.writeFile(
        path.join(root, ".babelrc"),
        JSON.stringify({
          presets: ["next/babel"],
          plugins: ["./replace-babel-sentinel.cjs", ...plugins],
        }),
      );
    };
    try {
      // `.babelrc` comes first in Next.js's lookup order, so babel.config.cjs
      // is never loaded.
      const defaultRoot = path.join(tmpRoot, "default");
      await setupFixture(defaultRoot);
      await writeConfig(defaultRoot, ["./replace-empty-module.cjs"]);
      await fsp.writeFile(
        path.join(defaultRoot, "babel.config.cjs"),
        `throw new Error("babel.config.cjs must not override the selected .babelrc");\n`,
      );
      await fsp.writeFile(
        path.join(defaultRoot, "replace-empty-module.cjs"),
        `module.exports = function () {
  return { visitor: { Program(path, state) {
    if (state.filename.endsWith("empty.js")) path.node.body = [];
  } } };
};\n`,
      );
      await fsp.writeFile(
        path.join(defaultRoot, "pages", "index.jsx"),
        `import React from "react";
import "../empty.js";
export default class Page extends React.Component {
  // A string expression: vinext keeps JSX as JSX for Vite's React transform,
  // so JSX text is never a StringLiteral when the project's plugins run.
  render() { return <div>{"BABEL_CONFIG_BEFORE"}</div>; }
}\n`,
      );
      await fsp.writeFile(
        path.join(defaultRoot, "empty.js"),
        `console.log("EMPTY_MODULE_MARKER");\n`,
      );
      const output = await buildFixture(defaultRoot);
      expect(output).toContain("BABEL_CONFIG_AFTER");
      expect(output).not.toContain("BABEL_CONFIG_BEFORE");
      expect(output).not.toContain("EMPTY_MODULE_MARKER");

      const packageRoot = path.join(tmpRoot, "transpile-package");
      await setupFixture(packageRoot);
      await writeConfig(packageRoot);
      const packageDir = path.join(packageRoot, "vendor", "node_modules", "babel-fixture-package");
      await fsp.mkdir(packageDir, { recursive: true });
      await fsp.writeFile(
        path.join(packageDir, "package.json"),
        JSON.stringify({ name: "babel-fixture-package", type: "module", exports: "./index.js" }),
      );
      await fsp.writeFile(
        path.join(packageDir, "index.js"),
        `export const packageSentinel = "PACKAGE_BABEL_BEFORE";\n`,
      );
      await fsp.writeFile(
        path.join(packageRoot, "pages", "index.jsx"),
        `import { packageSentinel } from "../vendor/node_modules/babel-fixture-package/index.js";
export default function Page() { return <div>{packageSentinel}</div>; }\n`,
      );
      await fsp.writeFile(
        path.join(packageRoot, "next.config.mjs"),
        `export default { transpilePackages: ["babel-fixture-package"] };\n`,
      );
      const packageOutput = await buildFixture(packageRoot);
      expect(packageOutput).toContain("PACKAGE_BABEL_AFTER");
      expect(packageOutput).not.toContain("PACKAGE_BABEL_BEFORE");

      const externalRoot = path.join(tmpRoot, "external-dir");
      const externalSourceRoot = path.join(tmpRoot, "external-source");
      await setupFixture(externalRoot);
      await writeConfig(externalRoot);
      await fsp.mkdir(externalSourceRoot);
      await fsp.writeFile(
        path.join(externalSourceRoot, "shared.js"),
        `export const externalSentinel = "PACKAGE_BABEL_BEFORE";\n`,
      );
      await fsp.writeFile(
        path.join(externalRoot, "pages", "index.jsx"),
        `import { externalSentinel } from "../../external-source/shared.js";
export default function Page() { return <div>{externalSentinel}</div>; }\n`,
      );
      await fsp.writeFile(
        path.join(externalRoot, "next.config.mjs"),
        `export default { experimental: { externalDir: true } };\n`,
      );
      const externalOutput = await buildFixture(externalRoot);
      expect(externalOutput).toContain("PACKAGE_BABEL_AFTER");
      expect(externalOutput).not.toContain("PACKAGE_BABEL_BEFORE");

      const forcedRoot = path.join(tmpRoot, "forced-swc");
      await setupFixture(forcedRoot);
      await writeConfig(forcedRoot);
      await fsp.writeFile(
        path.join(forcedRoot, "pages", "index.jsx"),
        `export default function Page() { return <div>BABEL_CONFIG_BEFORE</div>; }\n`,
      );
      await fsp.writeFile(
        path.join(forcedRoot, "next.config.mjs"),
        `export default { experimental: { forceSwcTransforms: true } };\n`,
      );
      const forcedOutput = await buildFixture(forcedRoot);
      expect(forcedOutput).toContain("BABEL_CONFIG_BEFORE");
      expect(forcedOutput).not.toContain("BABEL_CONFIG_AFTER");
    } finally {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  }, 240_000);

  it("replaces next/babel in JSON configs, including env and overrides", () => {
    const { options, changed } = rewriteNextBabelPreset({
      presets: [["next/babel", { "preset-env": {} }], "@babel/preset-flow"],
      env: { test: { presets: ["next/babel"] } },
      overrides: [{ test: "./x", presets: ["next/babel.js"] }],
      plugins: ["./local.cjs"],
    });
    expect(changed).toBe(true);
    expect(options.presets).toEqual([nextBabelSyntaxPreset, "@babel/preset-flow"]);
    expect((options.env as any).test.presets).toEqual([nextBabelSyntaxPreset]);
    expect((options.overrides as any)[0].presets).toEqual([nextBabelSyntaxPreset]);
    expect(options.plugins).toEqual(["./local.cjs"]);
    expect(rewriteNextBabelPreset({ presets: ["@babel/preset-env"] }).changed).toBe(false);
  });

  it("parses JSX and TypeScript, and drops Flow for TypeScript files", () => {
    const [plugin] = nextBabelSyntaxPreset().plugins as Array<{
      manipulateOptions(options: { filename?: string }, parserOptions: { plugins: string[] }): void;
    }>;
    const parse = (filename: string, plugins: string[]) => {
      const parserOptions = { plugins: [...plugins] };
      plugin!.manipulateOptions({ filename }, parserOptions);
      return parserOptions.plugins;
    };
    expect(parse("/app/page.js", ["flow"])).toEqual(["flow", "jsx"]);
    expect(parse("/app/page.ts", ["flow"])).toEqual(["typescript"]);
    expect(parse("/app/page.tsx", [])).toEqual(["typescript", "jsx"]);
  });

  it("skips Vite resource-query modules", () => {
    expect(isViteSpecialQuery("/app/source.js?raw")).toBe(true);
    expect(isViteSpecialQuery("/app/source.js?url&inline")).toBe(true);
    expect(isViteSpecialQuery("/app/source.js?worker")).toBe(true);
    expect(isViteSpecialQuery("/app/source.js?sharedworker")).toBe(true);
    expect(isViteSpecialQuery("/app/source.js?__rsc")).toBe(false);
  });
});
