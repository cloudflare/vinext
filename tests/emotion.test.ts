/**
 * `compiler.emotion` applies Next.js's emotion SWC transform and, outside the
 * React Server Components layer, the `@emotion/react` JSX runtime.
 *
 * Ported from Next.js:
 * - test/e2e/app-dir/emotion-js/index.test.ts (the `css` prop and an
 *   `importMap` re-export of `css`)
 *   https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/emotion-js/index.test.ts
 * - `getEmotionOptions` and the `importSource` choice in
 *   packages/next/src/build/swc/options.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { EmotionConfig } from "../packages/vinext/src/config/next-config.js";
import {
  createEmotionMdxPlugin,
  createEmotionPlugin,
  resolveEmotionSwcOptions,
} from "../packages/vinext/src/plugins/emotion.js";
import { createNextSwcLoader } from "../packages/vinext/src/plugins/next-swc.js";

type TransformResult = { code: string } | null;

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

/** A temporary project root where the repo's `next` (and its SWC) resolves. */
function createProjectRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-emotion-"));
  temporaryDirectories.push(root);
  fs.symlinkSync(
    path.resolve(import.meta.dirname, "../node_modules"),
    path.join(root, "node_modules"),
    "junction",
  );
  return root;
}

const IMPORT_MAP: EmotionConfig = {
  importMap: {
    "import-map-test": { styledCss: { canonicalImport: ["@emotion/react", "css"] } },
  },
};

function createPlugin(
  emotion: EmotionConfig,
  options: {
    root?: string;
    command?: "serve" | "build";
    tsconfigPath?: string;
    transpilePackages?: string[];
    mdx?: boolean;
    /** Vite's resolved `oxc` options, as `@vitejs/plugin-react` sets them. */
    oxc?: unknown;
  } = {},
) {
  const root = options.root ?? process.cwd();
  const loader = createNextSwcLoader(process.cwd(), {
    getTsconfigPath: () => options.tsconfigPath,
  });
  // As the styled-jsx plugin's configResolved does.
  loader.setProjectRoot(root);
  const pluginOptions = {
    loader,
    getEmotion: () => emotion,
    getTranspilePackages: () => options.transpilePackages ?? [],
  };
  const plugin = options.mdx
    ? createEmotionMdxPlugin(pluginOptions)
    : createEmotionPlugin(pluginOptions);
  (plugin.configResolved as (config: unknown) => void)({
    root,
    command: options.command ?? "build",
    environments: { client: { optimizeDeps: {} } },
    oxc: options.oxc ?? { jsx: { runtime: "automatic" } },
  });
  const transform = plugin.transform as {
    handler(this: unknown, code: string, id: string): Promise<TransformResult>;
  };
  return {
    plugin,
    appliesTo: (environment: string) =>
      (plugin.applyToEnvironment as (environment: { name: string }) => boolean)({
        name: environment,
      }),
    transformIn: (environment: string, code: string, id: string) =>
      transform.handler.call({ environment: { name: environment } }, code, id),
  };
}

describe("resolveEmotionSwcOptions (Next.js getEmotionOptions)", () => {
  it("is off unless configured", () => {
    expect(resolveEmotionSwcOptions(false, true)).toBeNull();
    expect(resolveEmotionSwcOptions(undefined, true)).toBeNull();
  });

  it("labels and maps sources in development only by default", () => {
    expect(resolveEmotionSwcOptions(true, true)).toEqual({
      enabled: true,
      autoLabel: true,
      sourcemap: true,
    });
    expect(resolveEmotionSwcOptions(true, false)).toEqual({
      enabled: true,
      autoLabel: false,
      sourcemap: false,
    });
  });

  it("maps autoLabel, labelFormat, importMap and sourceMap", () => {
    expect(resolveEmotionSwcOptions({ autoLabel: "always" }, false)).toMatchObject({
      autoLabel: true,
      sourcemap: false,
    });
    expect(resolveEmotionSwcOptions({ autoLabel: "never" }, true)).toMatchObject({
      autoLabel: false,
    });
    expect(
      resolveEmotionSwcOptions({ labelFormat: "[local]", sourceMap: false, ...IMPORT_MAP }, true),
    ).toEqual({
      enabled: true,
      autoLabel: true,
      sourcemap: false,
      labelFormat: "[local]",
      importMap: (IMPORT_MAP as { importMap: unknown }).importMap,
    });
  });
});

describe("vinext:emotion", () => {
  it("applies to no environment when compiler.emotion is off", () => {
    expect(createPlugin(false).appliesTo("client")).toBe(false);
    expect(createPlugin(true).appliesTo("client")).toBe(true);
    expect(createPlugin(true).appliesTo("ssr")).toBe(true);
  });

  it("leaves the React Server Components layer alone, as Next.js does", () => {
    // Next.js applies neither the emotion transform nor its JSX runtime to
    // the react-server layer.
    expect(createPlugin(true).appliesTo("rsc")).toBe(false);
    expect(createPlugin(true, { mdx: true }).appliesTo("rsc")).toBe(false);
  });

  it("selects @emotion/react's JSX runtime", async () => {
    const { transformIn } = createPlugin(true);
    const source = 'export default () => <h1 css={{ color: "blue" }}>Blue</h1>;';

    for (const environment of ["client", "ssr"]) {
      const result = await transformIn(environment, source, "/app/app/page.jsx");
      expect(result?.code).toBe(`/** @jsxImportSource @emotion/react */ ${source}`);
    }
  });

  it("selects @emotion/react's JSX runtime under react({ jsxRuntime: 'classic' })", async () => {
    // Vite's classic runtime ignores the pragma, and Next.js always compiles
    // JSX with the automatic runtime, so SWC compiles these modules too.
    const { transformIn } = createPlugin(true, { oxc: { jsx: { runtime: "classic" } } });
    const source = 'export default () => <h1 css={{ color: "blue" }}>Blue</h1>;';

    const result = await transformIn("client", source, "/app/app/page.jsx");
    expect(result?.code).toContain('from "@emotion/react/jsx-runtime"');
    expect(result?.code).not.toContain("<h1");
    expect(await transformIn("client", "export const a = 1;", "/app/lib.js")).toBeNull();
  });

  it("compiles transpilePackages but not other dependencies", async () => {
    const { transformIn } = createPlugin(true, { transpilePackages: ["ui-kit"] });
    const source = "export default () => <p />;";

    expect(await transformIn("client", source, "/app/node_modules/other/index.jsx")).toBeNull();
    expect((await transformIn("client", source, "/app/node_modules/ui-kit/index.jsx"))?.code).toBe(
      `/** @jsxImportSource @emotion/react */ ${source}`,
    );
  });

  it("leaves modules without JSX or with their own pragma alone", async () => {
    const { transformIn } = createPlugin(true);
    expect(await transformIn("client", "export const a = 1;", "/app/lib.js")).toBeNull();
    expect(await transformIn("client", "export const a = 1 < 2;", "/app/lib.ts")).toBeNull();
    expect(
      await transformIn(
        "client",
        "/** @jsxImportSource preact */ export default () => <p />;",
        "/app/page.jsx",
      ),
    ).toBeNull();
  });

  it("keeps a hashbang first", async () => {
    const { transformIn } = createPlugin(true);
    const source = "#!/usr/bin/env node\nexport default () => <p />;";
    expect((await transformIn("client", source, "/app/cli.jsx"))?.code).toBe(
      "#!/usr/bin/env node\n/** @jsxImportSource @emotion/react */ export default () => <p />;",
    );
  });

  it("reads a @jsxImportSource pragma only from comments ahead of the first statement", async () => {
    const { transformIn } = createPlugin(true);
    // Vite's compiler (OXC) ignores these, so the emotion runtime is still needed.
    for (const source of [
      'const note = "/* @jsxImportSource preact */"; export default () => <p />;',
      "export default () => <p />; // @jsxImportSource preact",
      'import "./a.css";\n/** @jsxImportSource preact */\nexport default () => <p />;',
      "; /** @jsxImportSource preact */ export default () => <p />;",
      // The comment sits inside an expression that continues the string.
      '"foo"\n/* @jsxImportSource preact */\n+ bar;\nexport default () => <p />;',
    ]) {
      expect((await transformIn("client", source, "/app/page.jsx"))?.code).toBe(
        `/** @jsxImportSource @emotion/react */ ${source}`,
      );
    }
    for (const pragma of [
      "// @jsxImportSource preact\n",
      "/* @jsxImportSource preact */ ",
      '"use client";\n/** @jsxImportSource preact */\n',
    ]) {
      expect(
        await transformIn("client", `${pragma}export default () => <p />;`, "/app/page.jsx"),
      ).toBeNull();
    }
  });

  it("compiles TypeScript import assignments, as Vite does", async () => {
    const { transformIn } = createPlugin(true);
    const source = [
      'import emotion = require("@emotion/react");',
      "export const red = emotion.css`color: red;`;",
    ].join("\n");

    for (const id of ["/app/styles.ts", "/app/styles.cts", "/app/styles.tsx"]) {
      const result = await transformIn("client", source, id);
      expect(result?.code).toContain('require("@emotion/react")');
    }
  });

  it("inherits a base config that two extended configs share", async () => {
    const root = createProjectRoot();
    const write = (name: string, json: unknown) =>
      fs.writeFileSync(path.join(root, name), JSON.stringify(json));
    write("tsconfig.base.json", { compilerOptions: { jsxImportSource: "theme-ui" } });
    write("tsconfig.a.json", {
      extends: "./tsconfig.base.json",
      compilerOptions: { jsxImportSource: "preact" },
    });
    write("tsconfig.b.json", { extends: "./tsconfig.base.json" });
    // The later parent wins, and it inherits the base's jsxImportSource.
    write("tsconfig.json", { extends: ["./tsconfig.a.json", "./tsconfig.b.json"] });
    const { transformIn } = createPlugin(true, { root });

    const source =
      'import { css } from "@emotion/react"; export default () => <p css={css`color: red;`} />;';
    expect((await transformIn("client", source, `${root}/page.jsx`))?.code).toContain(
      'from "theme-ui/jsx-runtime"',
    );
  });

  it("re-reads the tsconfig options when a restart reuses the loader", () => {
    const root = createProjectRoot();
    const tsconfig = path.join(root, "tsconfig.json");
    fs.writeFileSync(tsconfig, '{"compilerOptions":{"jsxImportSource":"preact"}}');
    const loader = createNextSwcLoader(root);
    loader.setProjectRoot(root);
    expect(loader.getCompilerOptions().jsxImportSource).toBe("preact");
    // An inline Vite config keeps its plugins through `server.restart()`,
    // which runs the config hooks (and so `setProjectRoot`) again.
    fs.writeFileSync(tsconfig, '{"compilerOptions":{"jsxImportSource":"theme-ui"}}');
    loader.setProjectRoot(root);
    expect(loader.getCompilerOptions().jsxImportSource).toBe("theme-ui");
  });

  it("lets tsconfig's jsxImportSource win, as Next.js does", async () => {
    const root = createProjectRoot();
    fs.writeFileSync(
      path.join(root, "tsconfig.base.json"),
      '{"compilerOptions":{"jsxImportSource":"theme-ui"}}',
    );
    fs.writeFileSync(path.join(root, "tsconfig.json"), '{"extends":"./tsconfig.base.json"}');
    fs.writeFileSync(
      path.join(root, "tsconfig.app.json"),
      '{"compilerOptions":{"jsxImportSource":"preact"}}',
    );
    const { transformIn } = createPlugin(true, { root });

    const plain = "export default () => <p />;";
    expect((await transformIn("client", plain, `${root}/page.jsx`))?.code).toBe(
      `/** @jsxImportSource theme-ui */ ${plain}`,
    );
    const source =
      'import { css } from "@emotion/react"; export default () => <p css={css`color: red;`} />;';
    const result = await transformIn("client", source, `${root}/page.jsx`);
    expect(result?.code).toContain('from "theme-ui/jsx-runtime"');

    // Next.js reads `typescript.tsconfigPath` in place of tsconfig.json.
    // Vite's compiler does not read that file, so the pragma names its runtime.
    const custom = createPlugin(true, { root, tsconfigPath: "tsconfig.app.json" });
    expect((await custom.transformIn("client", source, `${root}/page.jsx`))?.code).toContain(
      'from "preact/jsx-runtime"',
    );
    expect((await custom.transformIn("client", plain, `${root}/page.jsx`))?.code).toBe(
      `/** @jsxImportSource preact */ ${plain}`,
    );
  });

  it("extends a package's tsconfig through its package.json tsconfig field", async () => {
    // A nested app, so the package sits in its own node_modules above the repo's.
    const root = path.join(createProjectRoot(), "web");
    const sharedConfig = path.join(root, "node_modules", "shared-config");
    fs.mkdirSync(sharedConfig, { recursive: true });
    fs.writeFileSync(
      path.join(sharedConfig, "package.json"),
      '{"name":"shared-config","main":"index.js","tsconfig":"./base.json"}',
    );
    fs.writeFileSync(path.join(sharedConfig, "index.js"), "");
    fs.writeFileSync(
      path.join(sharedConfig, "base.json"),
      '{"compilerOptions":{"jsxImportSource":"theme-ui"}}',
    );
    fs.writeFileSync(path.join(root, "tsconfig.json"), '{"extends":"shared-config"}');
    const { transformIn } = createPlugin(true, { root });

    const plain = "export default () => <p />;";
    expect((await transformIn("client", plain, `${root}/page.jsx`))?.code).toBe(
      `/** @jsxImportSource theme-ui */ ${plain}`,
    );
  });

  it("runs Next.js's emotion transform on modules that import emotion", async () => {
    const { transformIn } = createPlugin(true);
    const source = [
      'import { css } from "@emotion/react";',
      "const red = css`",
      "  color: red;",
      "`;",
      "export default () => <p css={red}>Red</p>;",
    ].join("\n");

    const client = await transformIn("client", source, "/app/app/page.jsx");
    expect(client?.code).toContain('from "@emotion/react/jsx-runtime"');
    // The transform minifies the template; production builds add no label.
    expect(client?.code).toContain('css("color:red;")');
  });

  it("transforms compiled MDX that imports emotion", async () => {
    const { plugin, transformIn } = createPlugin(true, { mdx: true });
    // @mdx-js/rollup output: the MDX compiler already chose the JSX runtime.
    const compiled = [
      'import { jsx as _jsx } from "react/jsx-runtime";',
      'import { css } from "@emotion/react";',
      "export const red = css`",
      "  color: red;",
      "`;",
      'export default function MDXContent() { return _jsx("p", { children: "Red" }); }',
    ].join("\n");

    const result = await transformIn("client", compiled, "/app/app/page.mdx");
    expect(result?.code).toContain('css("color:red;")');
    expect(result?.code).toContain('from "react/jsx-runtime"');
    expect(result?.code).not.toContain("@emotion/react/jsx-runtime");
    expect(
      await transformIn("client", 'export default () => "plain";', "/app/app/plain.mdx"),
    ).toBeNull();
    // `@next/mdx` compiles `.md` files too.
    const { filter } = plugin.transform as { filter: { id: RegExp } };
    expect(["/app/app/page.mdx", "/app/app/page.md"].map((id) => filter.id.test(id))).toEqual([
      true,
      true,
    ]);
  });

  it("keeps the project's TypeScript settings, as Next.js passes them to SWC", async () => {
    const root = createProjectRoot();
    fs.writeFileSync(
      path.join(root, "tsconfig.json"),
      '{"compilerOptions":{"experimentalDecorators":true,"emitDecoratorMetadata":true}}',
    );
    const { transformIn } = createPlugin(true, { root });
    const source = [
      'import { css } from "@emotion/react";',
      "declare const observable: PropertyDecorator;",
      "export class Store { @observable color: string = 'red'; }",
      "export const red = css`color: red;`;",
    ].join("\n");

    const result = await transformIn("client", source, `${root}/store.mts`);
    expect(result?.code).toContain('"design:type", String');
    expect(result?.code).toContain('css("color:red;")');
  });

  it("keeps import attributes, as Next.js's transform does", async () => {
    const { transformIn } = createPlugin(true);
    const source = [
      'import { css } from "@emotion/react";',
      'import data from "./data.json" with { type: "json" };',
      "export const red = css`color: ${data.color};`;",
    ].join("\n");

    const result = await transformIn("client", source, "/app/lib.js");
    expect(result?.code).toMatch(/from "\.\/data\.json" with \{\s*type: "json"\s*\}/);
  });

  it("lets SWC reject invalid emotion options on any module, as under Next.js", async () => {
    const source = "export default () => <p />;";
    for (const emotion of [
      { labelFormat: 1 },
      // Next.js's schema allows this; its SWC requires `canonicalImport`.
      { importMap: { pkg: { x: {} } } },
    ]) {
      const { transformIn } = createPlugin(emotion as unknown as EmotionConfig);
      await expect(transformIn("client", source, "/app/page.jsx")).rejects.toThrow();
    }
    expect(
      (await createPlugin(IMPORT_MAP).transformIn("client", source, "/app/page.jsx"))?.code,
    ).toBe(`/** @jsxImportSource @emotion/react */ ${source}`);
  });

  it("parses generic arrow functions in .mts and .cts modules", async () => {
    const { transformIn } = createPlugin(true);
    const source = [
      'import { css } from "@emotion/react";',
      "export const identity = <T>(value: T) => value;",
      "export const red = css`color: red;`;",
    ].join("\n");

    for (const id of ["/app/lib.mts", "/app/lib.cts"]) {
      const result = await transformIn("client", source, id);
      expect(result?.code).toContain("identity = (value)=>value");
      expect(result?.code).toContain('css("color:red;")');
    }
  });

  it("transforms transpilePackages the dev dependency optimizer pre-bundles", async () => {
    const pluginOptions = (transpilePackages: string[]) => ({
      loader: createNextSwcLoader(process.cwd()),
      getEmotion: () => true as EmotionConfig,
      getTranspilePackages: () => transpilePackages,
    });
    type OptimizerPlugin = {
      transform: {
        filter: { id: RegExp };
        handler: (code: string, id: string) => Promise<TransformResult>;
      };
    };
    const optimizerPlugins = (name: string, transpilePackages: string[]) => {
      const plugin = createEmotionPlugin(pluginOptions(transpilePackages));
      const config: { optimizeDeps?: { rolldownOptions?: { plugins?: unknown } } } = {};
      (plugin.configEnvironment as (name: string, config: unknown) => void)(name, config);
      const plugins = config.optimizeDeps?.rolldownOptions?.plugins;
      return (Array.isArray(plugins) ? plugins : []) as OptimizerPlugin[];
    };

    expect(optimizerPlugins("client", [])).toEqual([]);
    expect(optimizerPlugins("rsc", ["@acme/ui"])).toEqual([]);
    const [optimizer] = optimizerPlugins("client", ["@acme/ui"]);
    expect(optimizerPlugins("ssr", ["@acme/ui"])).toHaveLength(1);
    // Vite keys pre-bundles by optimizer plugin names.
    const name = (transpilePackages: string[]) =>
      (optimizerPlugins("client", transpilePackages)[0] as unknown as { name: string }).name;
    expect(name(["@acme/ui"])).toBe(name(["@acme/ui"]));
    expect(name(["@acme/ui"])).not.toBe(name(["@acme/ui", "ui-kit"]));

    // The name reads the tsconfig of Vite's `root`, which `configEnvironment`
    // sees before `configResolved`.
    const rootName = (compilerOptions: Record<string, unknown>) => {
      const root = createProjectRoot();
      fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions }));
      const plugin = createEmotionPlugin(pluginOptions(["@acme/ui"]));
      (plugin.config as (config: unknown) => void)({ root });
      const config = { optimizeDeps: { rolldownOptions: { plugins: [] as { name: string }[] } } };
      (plugin.configEnvironment as (name: string, config: unknown) => void)("client", config);
      return config.optimizeDeps.rolldownOptions.plugins[0].name;
    };
    expect(rootName({ jsxImportSource: "preact" })).not.toBe(
      rootName({ jsxImportSource: "theme-ui" }),
    );
    // Every tsconfig option the transform reads changes its output.
    expect(rootName({ experimentalDecorators: true })).not.toBe(rootName({}));

    const { filter, handler } = optimizer.transform;
    expect(filter.id.test("/app/node_modules/@acme/ui/dist/index.jsx")).toBe(true);
    expect(filter.id.test("C:\\app\\node_modules\\@acme\\ui\\index.jsx")).toBe(true);
    expect(filter.id.test("/app/node_modules/@acme/uikit/index.jsx")).toBe(false);
    expect(filter.id.test("/app/node_modules/other/index.jsx")).toBe(false);

    const source = "export default () => <p />;";
    expect((await handler(source, "/app/node_modules/@acme/ui/index.jsx"))?.code).toBe(
      `/** @jsxImportSource @emotion/react */ ${source}`,
    );
    expect(await handler(source, "/app/node_modules/@acme/ui/styles.css")).toBeNull();
  });

  it("labels styles in development and follows importMap", async () => {
    const { transformIn } = createPlugin(IMPORT_MAP, { command: "serve" });
    const source = [
      '"use client";',
      'import { styledCss } from "import-map-test";',
      "const red = styledCss`color: red;`;",
      "export default () => <p css={red}>Red</p>;",
    ].join("\n");

    const result = await transformIn("client", source, "/app/app/page.js");
    expect(result?.code).toMatch(/styledCss\("color:red;", "red"/);
    expect(result?.code).toContain('from "@emotion/react/jsx-dev-runtime"');
  });

  it("prebundles the selected JSX runtime for the dev client when it is installed", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-emotion-"));
    temporaryDirectories.push(root);
    fs.writeFileSync(path.join(root, "package.json"), "{}");
    for (const name of ["@emotion/react", "preact", "esm-only-jsx"]) {
      const packageRoot = path.join(root, "node_modules", name);
      fs.mkdirSync(packageRoot, { recursive: true });
      fs.writeFileSync(
        path.join(packageRoot, "package.json"),
        JSON.stringify({
          name,
          // An ESM-only runtime exports its entries under `import` only.
          exports:
            name === "esm-only-jsx"
              ? {
                  "./jsx-runtime": { import: "./jsx-runtime.js" },
                  "./jsx-dev-runtime": { import: "./jsx-dev-runtime.js" },
                }
              : {
                  "./jsx-runtime": "./jsx-runtime.js",
                  "./jsx-dev-runtime": "./jsx-dev-runtime.js",
                },
        }),
      );
      fs.writeFileSync(path.join(packageRoot, "jsx-runtime.js"), "");
      fs.writeFileSync(path.join(packageRoot, "jsx-dev-runtime.js"), "");
    }
    fs.writeFileSync(
      path.join(root, "tsconfig.app.json"),
      '{"compilerOptions":{"jsxImportSource":"preact"}}',
    );
    fs.writeFileSync(
      path.join(root, "tsconfig.esm.json"),
      '{"compilerOptions":{"jsxImportSource":"esm-only-jsx"}}',
    );
    fs.writeFileSync(
      path.join(root, "tsconfig.missing.json"),
      '{"compilerOptions":{"jsxImportSource":"not-installed"}}',
    );
    // A package subpath: the runtime is `<subpath>/jsx-runtime`.
    fs.writeFileSync(
      path.join(root, "tsconfig.subpath.json"),
      '{"compilerOptions":{"jsxImportSource":"preact/compat"}}',
    );

    const configure = (
      emotion: EmotionConfig,
      command: "serve" | "build",
      tsconfigPath?: string,
    ) => {
      type OptimizeDeps = { include?: string[]; noDiscovery?: boolean };
      const config = {
        root,
        command,
        environments: {
          client: { optimizeDeps: {} as OptimizeDeps },
          rsc: { optimizeDeps: {} as OptimizeDeps },
          ssr: { optimizeDeps: { noDiscovery: true } as OptimizeDeps },
          worker: { optimizeDeps: {} as OptimizeDeps },
        },
      };
      const plugin = createEmotionPlugin({
        loader: createNextSwcLoader(root, { getTsconfigPath: () => tsconfigPath }),
        getEmotion: () => emotion,
      });
      (plugin.configResolved as (config: unknown) => void)(config);
      const { client, rsc, ssr, worker } = config.environments;
      // A Worker's optimizer discovers dependencies like the browser's; Node
      // SSR's does not, and the RSC layer never uses the runtime.
      expect(worker.optimizeDeps.include).toEqual(client.optimizeDeps.include);
      expect(ssr.optimizeDeps.include).toBeUndefined();
      expect(rsc.optimizeDeps.include).toBeUndefined();
      return client.optimizeDeps.include;
    };

    expect(configure(true, "serve")).toEqual([
      "@emotion/react/jsx-runtime",
      "@emotion/react/jsx-dev-runtime",
    ]);
    // The dependency scan reads no custom `typescript.tsconfigPath`.
    expect(configure(true, "serve", "tsconfig.app.json")).toEqual([
      "preact/jsx-runtime",
      "preact/jsx-dev-runtime",
    ]);
    expect(configure(true, "serve", "tsconfig.esm.json")).toEqual([
      "esm-only-jsx/jsx-runtime",
      "esm-only-jsx/jsx-dev-runtime",
    ]);
    expect(configure(true, "serve", "tsconfig.missing.json")).toBeUndefined();
    expect(configure(true, "serve", "tsconfig.subpath.json")).toEqual([
      "preact/compat/jsx-runtime",
      "preact/compat/jsx-dev-runtime",
    ]);
    expect(configure(false, "serve")).toBeUndefined();
    expect(configure(true, "build")).toBeUndefined();
  });
});
