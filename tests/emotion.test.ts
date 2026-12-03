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

const IMPORT_MAP: EmotionConfig = {
  importMap: {
    "import-map-test": { styledCss: { canonicalImport: ["@emotion/react", "css"] } },
  },
};

function createPlugin(
  emotion: EmotionConfig,
  options: { root?: string; command?: "serve" | "build" } = {},
) {
  const root = options.root ?? process.cwd();
  const plugin = createEmotionPlugin({
    loader: createNextSwcLoader(process.cwd()),
    getEmotion: () => emotion,
  });
  (plugin.configResolved as (config: unknown) => void)({
    root,
    command: options.command ?? "build",
    environments: { client: { optimizeDeps: {} } },
  });
  const transform = plugin.transform as {
    handler(this: unknown, code: string, id: string): Promise<TransformResult>;
  };
  return {
    plugin,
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
    expect(createPlugin(false).plugin.applyToEnvironment).toBeTypeOf("function");
    const applies = (emotion: EmotionConfig) =>
      (createPlugin(emotion).plugin.applyToEnvironment as () => boolean)();
    expect(applies(false)).toBe(false);
    expect(applies(true)).toBe(true);
  });

  it("selects @emotion/react's JSX runtime outside the RSC layer", async () => {
    const { transformIn } = createPlugin(true);
    const source = 'export default () => <h1 css={{ color: "blue" }}>Blue</h1>;';

    for (const environment of ["client", "ssr"]) {
      const result = await transformIn(environment, source, "/app/app/page.jsx");
      expect(result?.code).toBe(`/** @jsxImportSource @emotion/react */ ${source}`);
    }
    // Next.js keeps React's runtime for the react-server layer.
    expect(await transformIn("rsc", source, "/app/app/page.jsx")).toBeNull();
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

  it("lets tsconfig's jsxImportSource win, as Next.js does", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-emotion-"));
    temporaryDirectories.push(root);
    fs.writeFileSync(
      path.join(root, "tsconfig.base.json"),
      '{"compilerOptions":{"jsxImportSource":"theme-ui"}}',
    );
    fs.writeFileSync(path.join(root, "tsconfig.json"), '{"extends":"./tsconfig.base.json"}');
    const { transformIn } = createPlugin(true, { root });

    expect(
      await transformIn("client", "export default () => <p />;", `${root}/page.jsx`),
    ).toBeNull();
    const result = await transformIn(
      "client",
      'import { css } from "@emotion/react"; export default () => <p css={css`color: red;`} />;',
      `${root}/page.jsx`,
    );
    expect(result?.code).toContain('from "theme-ui/jsx-runtime"');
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

    const server = await transformIn("rsc", source, "/app/app/page.jsx");
    expect(server?.code).toContain('from "react/jsx-runtime"');
    expect(server?.code).toContain('css("color:red;")');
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

  it("prebundles the JSX runtime for the dev client when @emotion/react is installed", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-emotion-"));
    temporaryDirectories.push(root);
    const emotionRoot = path.join(root, "node_modules", "@emotion", "react");
    fs.mkdirSync(emotionRoot, { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), "{}");
    fs.writeFileSync(
      path.join(emotionRoot, "package.json"),
      JSON.stringify({
        name: "@emotion/react",
        exports: {
          "./jsx-runtime": "./jsx-runtime.js",
          "./jsx-dev-runtime": "./jsx-dev-runtime.js",
        },
      }),
    );
    fs.writeFileSync(path.join(emotionRoot, "jsx-runtime.js"), "");
    fs.writeFileSync(path.join(emotionRoot, "jsx-dev-runtime.js"), "");

    const configure = (emotion: EmotionConfig, command: "serve" | "build") => {
      const config = {
        root,
        command,
        environments: { client: { optimizeDeps: {} as { include?: string[] } } },
      };
      const plugin = createEmotionPlugin({
        loader: createNextSwcLoader(root),
        getEmotion: () => emotion,
      });
      (plugin.configResolved as (config: unknown) => void)(config);
      return config.environments.client.optimizeDeps.include;
    };

    expect(configure(true, "serve")).toEqual([
      "@emotion/react/jsx-runtime",
      "@emotion/react/jsx-dev-runtime",
    ]);
    expect(configure(false, "serve")).toBeUndefined();
    expect(configure(true, "build")).toBeUndefined();
  });
});
