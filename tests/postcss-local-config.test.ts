/**
 * Per-directory PostCSS configs.
 *
 * Turbopack picks a PostCSS config per stylesheet:
 * - with `experimental.turbopackLocalPostcssConfig: true`
 *   (`PostCssConfigLocation::LocalPathOrProjectPath`) the nearest config from
 *   the CSS file's directory wins, falling back to the project root;
 * - by default (`ProjectPathOrLocalPath`) the project root config wins, and the
 *   CSS file's directory is searched only when the root has none.
 *
 * Ported from Next.js:
 *   test/e2e/app-dir/turbopack-postcss-multiple-configs/turbopack-postcss-multiple-configs.test.ts
 *   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/turbopack-postcss-multiple-configs/turbopack-postcss-multiple-configs.test.ts
 * Source: turbopack/crates/turbopack-node/src/transforms/postcss.rs (PostCssConfigLocation)
 *
 * The fixtures use `"type": "commonjs"` so the CommonJS `postcss.config.js`
 * files load regardless of the separate `"type": "module"` issue. The root
 * config of `app-postcss-local-configs` leaves `color` alone, like upstream's,
 * and turns `background-color: red` green, which shows where it ran.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { preprocessCSS, resolveConfig, type UserConfig, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { NextConfigInput } from "../packages/vinext/src/config/next-config.js";
import { resolvePerFilePostcssConfig } from "../packages/vinext/src/plugins/postcss.js";
import {
  buildAppFixture,
  createAppFixtureBuilder,
  createIsolatedFixture,
  removeIsolatedFixtureSync,
  startFixtureServer,
} from "./helpers.js";

const execFileAsync = promisify(execFile);

type PostcssOption = NonNullable<UserConfig["css"]>["postcss"];

// `color: red`, not `background-color: red`.
const TEXT_RED = /(?<![-\w])color\s*:\s*red/;

async function startServer(fixture: string, nextConfig?: NextConfigInput) {
  const dir = await createIsolatedFixture(
    path.resolve(import.meta.dirname, "./fixtures", fixture),
    `vinext-${fixture}-`,
  );
  const { server, baseUrl } = await startFixtureServer(dir, { appRouter: true, nextConfig });
  // Render once so dependency optimization settles before the server closes
  // and the isolated fixture is removed.
  const res = await fetch(`${baseUrl}/`);
  expect(res.status).toBe(200);
  await res.text();
  return { dir, server, baseUrl };
}

/** The declarations of the first rule with this selector. */
function ruleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  const start = css.search(new RegExp(`${escaped}\\s*\\{`));
  expect(start, `${selector} in ${css}`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
}

async function fetchCss(baseUrl: string, file: string): Promise<string> {
  const res = await fetch(`${baseUrl}/${file}?direct`);
  expect(res.status).toBe(200);
  return res.text();
}

describe("experimental.turbopackLocalPostcssConfig: true", () => {
  let dir: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ dir, server, baseUrl } = await startServer("app-postcss-local-configs"));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (dir) removeIsolatedFixtureSync(dir);
  });

  it("renders the page", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="dir1-file01"');
    expect(html).toContain('id="dir2-file01"');
  });

  it("applies each directory's PostCSS config over the root config", async () => {
    const dir1 = await fetchCss(baseUrl, "styles/dir1/style01.module.css");
    const dir2 = await fetchCss(baseUrl, "styles/dir2/style01.module.css");
    expect(dir1).toMatch(/color\s*:\s*(blue|#00f)/);
    expect(dir2).toMatch(/color\s*:\s*(purple|#800080)/);
    expect(`${dir1}\n${dir2}`).not.toMatch(TEXT_RED);
  });

  it("runs only the directory's config, not the root config as well", async () => {
    const dir1 = await fetchCss(baseUrl, "styles/dir1/style01.module.css");
    expect(dir1).toMatch(/background-color\s*:\s*red/);
  });

  it("applies the directory's config to global CSS", async () => {
    const css = await fetchCss(baseUrl, "styles/dir2/global.css");
    expect(css).toMatch(/color\s*:\s*(purple|#800080)/);
    expect(css).not.toMatch(TEXT_RED);
  });

  it("applies the root config where a directory has none", async () => {
    const css = await fetchCss(baseUrl, "styles/root/style01.module.css");
    expect(css).toMatch(/background-color\s*:\s*green/);
    expect(css).toMatch(TEXT_RED);
  });

  it("transforms an @imported stylesheet that uses the same config with it", async () => {
    // styles/dir1/imports-same.css imports styles/dir1/imported.css: both use
    // dir1's config, as in Turbopack.
    const css = await fetchCss(baseUrl, "styles/dir1/imports-same.css");
    for (const selector of [".dir1-imports-same", ".dir1-imported"]) {
      expect(ruleBody(css, selector)).toMatch(/color\s*:\s*(blue|#00f)/);
      expect(ruleBody(css, selector)).toMatch(/background-color\s*:\s*red/);
    }
  });

  it("keeps the root config for a stylesheet whose @imports use another config", async () => {
    // Vite's postcss-import inlines a stylesheet's imports before any
    // configured plugin runs, so one config runs over them all. Turbopack
    // transforms each file with its own config; with no single config to
    // match it, both files keep the root config, as before per-directory
    // configs: styles/root/imports.css (root config) imports
    // styles/dir1/imported.css (dir1's), and styles/dir1/imports-root.css
    // imports styles/root/plain.css.
    for (const [file, selectors] of [
      ["styles/root/imports.css", [".root-imports", ".dir1-imported"]],
      ["styles/dir1/imports-root.css", [".dir1-imports-root", ".root-plain"]],
    ] as const) {
      const css = await fetchCss(baseUrl, file);
      for (const selector of selectors) {
        expect(ruleBody(css, selector)).toMatch(TEXT_RED);
        expect(ruleBody(css, selector)).toMatch(/background-color\s*:\s*green/);
      }
    }
  });

  it("loads a TypeScript config that Node can't run natively", async () => {
    const css = await fetchCss(baseUrl, "styles/dir3/style01.module.css");
    expect(css).toMatch(/color\s*:\s*orange/);
    expect(css).not.toMatch(TEXT_RED);
  });

  it("treats transpilePackages stylesheets as app code, other node_modules as foreign", async () => {
    // `css-pkg` is in the fixture's transpilePackages, so like app code its
    // stylesheet gets the nearest config (styles/dir1's). Any other package's
    // stylesheet gets the project root's config only. The files don't need to
    // exist: preprocessCSS compiles the given source as that file.
    const source = ".pkg { color: red; background-color: red; }";
    const nested = path.join(dir, "styles/dir1/node_modules");
    const transpiled = await preprocessCSS(
      source,
      path.join(nested, "css-pkg/style.css"),
      server.config,
    );
    expect(transpiled.code).toMatch(/color\s*:\s*(blue|#00f)/);
    expect(transpiled.code).toMatch(/background-color\s*:\s*red/);
    const foreign = await preprocessCSS(
      source,
      path.join(nested, "other-pkg/style.css"),
      server.config,
    );
    expect(foreign.code).toMatch(TEXT_RED);
    expect(foreign.code).toMatch(/background-color\s*:\s*green/);
  });

  it("rejects a falsy array entry, as Turbopack's loader does", async () => {
    // styles/falsy-plugin's config is `{ plugins: [false] }`. Turbopack passes
    // array entries to PostCSS unchanged, and PostCSS rejects `false`.
    await expect(
      preprocessCSS(
        ".x { color: red; }",
        path.join(dir, "styles/falsy-plugin/x.css"),
        server.config,
      ),
    ).rejects.toThrow(/false is not a PostCSS plugin/);
  });

  it("rejects null plugins, as Turbopack's loader does", async () => {
    await expect(
      preprocessCSS(
        ".x { color: red; }",
        path.join(dir, "styles/null-plugins/x.css"),
        server.config,
      ),
    ).rejects.toThrow(/PostCSS config plugins are null/);
  });

  it("rejects a null CommonJS export, as Turbopack's loader does", async () => {
    // styles/null-config's `.cts` config sets `module.exports = null`.
    await expect(
      preprocessCSS(
        ".x { color: red; }",
        path.join(dir, "styles/null-config/x.css"),
        server.config,
      ),
    ).rejects.toThrow(/PostCSS config is null/);
  });

  it("calls a function plugin's default export, as Turbopack's loader does", async () => {
    // styles/callable-default's factory is a wrapper (black) whose `default`
    // is the real factory, which applies the configured indigo.
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/callable-default/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*indigo/);
  });

  it("picks an ES module plugin's default export once, as Turbopack's loader does", async () => {
    // styles/esm-default-prop names `./plugin.mjs`, whose default export is a
    // factory (darkcyan from the config) with a `default` of its own (black).
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/esm-default-prop/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*darkcyan/);
  });

  it("provides CommonJS globals to a .cts config that starts with a hashbang", async () => {
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/hashbang/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*khaki/);
  });

  it("keeps the CommonJS interop's helper names clear of a .cts config's own bindings", async () => {
    // styles/helper-names-cts declares each name the interop used to inject.
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/helper-names-cts/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*olive/);
  });

  it("reads an .mjs config's default export when it exports values shaped like the interop's wrapper", async () => {
    // styles/helper-names-mjs exports such values directly and through
    // `export *`.
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/helper-names-mjs/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*orchid/);
  });

  it("gives a .cts config's top-level this as module.exports, as CommonJS does", async () => {
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/this-cts/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*teal/);
  });

  it("leaves an ES module .ts config's top-level this undefined", async () => {
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/this-esm-ts/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*plum/);
  });

  it("lets a .cts config reassign the CommonJS wrapper's parameters", async () => {
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/reassign-cts/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*sienna/);
  });

  it("gives require to a .cts config's import-equals declaration", async () => {
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/import-equals-cts/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*salmon/);
  });

  it("keeps the CommonJS wrapper's parameters when a .cts config redeclares them with var", async () => {
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/var-module-cts/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*coral/);
  });

  it("follows the nearest package.json type for a .ts config's top-level this", async () => {
    // styles/type-module-ts has no import or export, but `"type": "module"`
    // makes it an ES module; styles/type-commonjs-ts imports, but
    // `"type": "commonjs"` keeps it CommonJS.
    const esm = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/type-module-ts/x.css"),
      server.config,
    );
    expect(esm.code).toMatch(/color\s*:\s*gold/);
    const cjs = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/type-commonjs-ts/x.css"),
      server.config,
    );
    expect(cjs.code).toMatch(/color\s*:\s*orange/);
  });

  it("reads a .cts config whose module.exports only has a new prototype", async () => {
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/proto-cts/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*linen/);
  });

  it("treats a null export of a natively imported .js config as empty, as Turbopack does", async () => {
    // styles/null-js's `.js` config sets `module.exports = null`. Turbopack's
    // loader for a `.js` config exports `mod.default ?? mod`, the namespace
    // here, which has no plugins: neither it nor the root config runs.
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/null-js/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*red/);
  });

  it("applies a .cts config's TypeScript export assignment", async () => {
    // styles/export-assign's `.cts` config is `export = { plugins: [...] }`.
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/export-assign/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*peru/);
  });

  it("applies a .cts export assignment that reads no other CommonJS global", async () => {
    // styles/export-assign-only's config is `export = { plugins: [...] }`, with
    // no `require`, `module` or `exports` in its source.
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/export-assign-only/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*sienna/);
  });

  it("applies a .cts export assignment in a config that binds its own module", async () => {
    // styles/export-assign-own-module's config declares `const module` and
    // `export = { plugins: [...] }`. SWC, which Turbopack compiles it with,
    // renames the local `module`, so the export assignment still sets the
    // CommonJS module's exports.
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/export-assign-own-module/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*indigo/);
  });

  it("uses the default export of a .cjs config marked __esModule", async () => {
    // styles/esmodule-cjs sets `exports.__esModule` and `exports.default`.
    // Turbopack imports its default, as Vite's postcss-load-config does.
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/esmodule-cjs/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*plum/);
  });

  it("calls a CommonJS plugin's factory in the turn its module loads", async () => {
    // styles/microtask-order's plugin queues a microtask when it loads, and
    // records whether its factory ran first, as in Turbopack's loader.
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/microtask-order/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*khaki/);
  });

  it("uses the default export of a .cts config marked __esModule", async () => {
    // styles/esmodule-cts sets `exports.__esModule` and `exports.default`, as
    // TypeScript compiles `export default`. Turbopack imports its default.
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/esmodule-cts/x.css"),
      server.config,
    );
    expect(code).toMatch(/color\s*:\s*orchid/);
  });

  it("runs each plugin factory before the next plugin module loads", async () => {
    // styles/factory-order's first plugin factory sets the color its second
    // plugin module reads when it is evaluated, as Turbopack's loader
    // requires each plugin and calls its factory in turn.
    const probe = globalThis as { __postcssFactoryOrderColor?: string };
    delete probe.__postcssFactoryOrderColor;
    try {
      const { code } = await preprocessCSS(
        ".x { color: red; }",
        path.join(dir, "styles/factory-order/x.css"),
        server.config,
      );
      expect(code).toMatch(/color\s*:\s*lime/);
    } finally {
      delete probe.__postcssFactoryOrderColor;
    }
  });

  it("rejects a plugin module whose exports are a Promise of a factory", async () => {
    // styles/thenable-export's plugin is `module.exports = Promise.resolve(f)`.
    // Turbopack's loader calls what `require()` returns, which isn't a function.
    await expect(
      preprocessCSS(
        ".x { color: red; }",
        path.join(dir, "styles/thenable-export/x.css"),
        server.config,
      ),
    ).rejects.toThrow(/is not a function/);
  });

  it("passes what an async plugin factory returns to PostCSS, which rejects it", async () => {
    // styles/async-factory names a plugin whose factory returns a Promise.
    // Turbopack's loader calls factories synchronously, so PostCSS gets the
    // Promise.
    await expect(
      preprocessCSS(
        ".x { color: red; }",
        path.join(dir, "styles/async-factory/x.css"),
        server.config,
      ),
    ).rejects.toThrow(/\[object Promise\] is not a PostCSS plugin/);
  });

  it("rejects a null default export, as Turbopack's loader does", async () => {
    // styles/null-default's `.mts` config is `export default null`.
    await expect(
      preprocessCSS(
        ".x { color: red; }",
        path.join(dir, "styles/null-default/x.css"),
        server.config,
      ),
    ).rejects.toThrow(/PostCSS config is null/);
  });

  it.each(["mjs", "mts"])(
    "runs an .%s config as an ES module, without CommonJS globals",
    async (extension) => {
      // styles/<extension>-esm's plugin turns `color: red` wheat when
      // `require`, `module` and `exports` are all undefined in its config,
      // crimson if not.
      const { code } = await preprocessCSS(
        ".x { color: red; }",
        path.join(dir, `styles/${extension}-esm/x.css`),
        server.config,
      );
      expect(code).toMatch(/color\s*:\s*wheat/);
    },
  );

  it("applies the root config to a virtual stylesheet", async () => {
    // A `data:text/css` import compiles as a virtual module with no
    // directory of its own; Turbopack gives such a source the project config.
    const { code } = await preprocessCSS(
      ".virtual { color: red; background-color: red; }",
      "\0vinext-data-css/0123456789abcdef.css",
      server.config,
    );
    expect(code).toMatch(/background-color\s*:\s*green/);
  });
});

// A post-enforced plugin after vinext() sets an explicit css.postcss in its
// own post-ordered config hook, which runs after vinext's.
const explicitColorPlugin = {
  postcssPlugin: "explicit-color",
  Declaration: {
    color(decl: { value: string }) {
      if (decl.value === "red") decl.value = "chocolate";
    },
  },
};

type LatePostcssHook = (config: { css?: { postcss?: unknown } }) => UserConfig | void;
const returnPostcss =
  (postcss: object): LatePostcssHook =>
  () => ({ css: { postcss } });

describe.each([
  {
    label: "explicit plugins",
    hook: returnPostcss({ plugins: [explicitColorPlugin] }),
    color: "chocolate",
  },
  // Any inline css.postcss object makes Vite load no config file, so no
  // config runs, as when the user's own config sets it.
  { label: "only a non-plugin option", hook: returnPostcss({ map: false }), color: "red" },
  { label: "an empty object", hook: returnPostcss({}), color: "red" },
  { label: "no plugins", hook: returnPostcss({ plugins: [] }), color: "red" },
  // Vite passes the merged config to each hook, and keeps changes a hook
  // makes to it in place when it returns nothing.
  {
    label: "an option set in place",
    hook: ((config) => {
      config.css ??= {};
      config.css.postcss ??= {};
      (config.css.postcss as { map?: boolean }).map = false;
    }) satisfies LatePostcssHook,
    color: "red",
  },
  {
    label: "a plugin added in place",
    hook: ((config) => {
      config.css ??= {};
      config.css.postcss ??= {};
      const postcss = config.css.postcss as { plugins?: unknown[] };
      (postcss.plugins ??= []).push(explicitColorPlugin);
    }) satisfies LatePostcssHook,
    color: "chocolate",
  },
])(
  "experimental.turbopackLocalPostcssConfig: true, css.postcss with $label set by a later plugin",
  ({ hook, color }) => {
    let dir: string;
    let server: ViteDevServer;

    beforeAll(async () => {
      dir = await createIsolatedFixture(
        path.resolve(import.meta.dirname, "./fixtures/app-postcss-local-configs"),
        "vinext-app-postcss-local-configs-later-",
      );
      ({ server } = await startFixtureServer(dir, {
        appRouter: true,
        listen: false,
        appendPlugins: [
          {
            name: "explicit-postcss",
            enforce: "post",
            config: { order: "post", handler: hook },
          },
        ],
      }));
    }, 60_000);

    afterAll(async () => {
      await server?.close();
      if (dir) removeIsolatedFixtureSync(dir);
    });

    it("runs no per-directory config", async () => {
      const { code } = await preprocessCSS(
        ".x { color: red; }",
        path.join(dir, "styles/dir1/x.css"),
        server.config,
      );
      expect(code).toMatch(new RegExp(`color\\s*:\\s*${color}`));
    });
  },
);

describe("experimental.turbopackLocalPostcssConfig: true, dev server shutdown", () => {
  let dir: string;
  let server: ViteDevServer;

  beforeAll(async () => {
    ({ dir, server } = await startServer("app-postcss-local-configs"));
  }, 60_000);

  afterAll(async () => {
    delete (globalThis as { __gatedPostcss?: unknown }).__gatedPostcss;
    await server?.close();
    if (dir) removeIsolatedFixtureSync(dir);
  });

  it("keeps a TypeScript config's runner open until every environment has closed", async () => {
    // Vite closes a dev server's environments concurrently, each after only
    // its own transforms. styles/gated's plugin waits on a gate, then imports
    // a module through its config's runner, while one environment closes.
    let reached!: () => void;
    const reachedGate = new Promise<void>((resolve) => (reached = resolve));
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    (globalThis as { __gatedPostcss?: unknown }).__gatedPostcss = { reached, gate };

    const compiled = preprocessCSS(
      ".x { color: red; }",
      path.join(dir, "styles/gated/x.css"),
      server.config,
    );
    await reachedGate;
    await server.environments.client.close();
    open();
    expect((await compiled).code).toMatch(/color\s*:\s*khaki/);
  }, 60_000);
});

describe("experimental.turbopackLocalPostcssConfig: true, CommonJS root config under type: module", () => {
  // tests/fixtures/postcss-cjs-local-plugin is a "type": "module" app whose
  // root postcss.config.cjs requires a local CommonJS .js plugin. With the
  // flag on, vinext's per-stylesheet plugin loads the root config, through the
  // same CommonJS loader the root config gets when Vite loads it.
  const root = path.resolve(import.meta.dirname, "fixtures/postcss-cjs-local-plugin");

  it("applies the root config's local CommonJS plugin", async () => {
    const perFile = resolvePerFilePostcssConfig(root, true, []);
    expect(perFile).toBeDefined();
    try {
      const config = await resolveConfig(
        {
          root,
          configFile: false,
          logLevel: "silent",
          css: { postcss: perFile?.config as PostcssOption },
        },
        "serve",
      );
      const { code } = await preprocessCSS(
        ".x { color: red; }",
        path.join(root, "app/x.module.css"),
        config,
      );
      expect(code).toMatch(/color\s*:\s*green/);
    } finally {
      await perFile?.close();
    }
  });
});

describe("experimental.turbopackLocalPostcssConfig: true, symlinked config", () => {
  // styles/symlinked/postcss.config.js links to styles/symlink-target's, whose
  // named plugin is installed only beside it. Like Turbopack, vinext loads the
  // config through its real path, so the plugin resolves. The checked-in
  // fixture is used as it is: isolated copies leave nested node_modules out.
  const root = path.resolve(import.meta.dirname, "fixtures/app-postcss-local-configs");

  it("resolves a symlinked config's plugins from its target's directory", async () => {
    const perFile = resolvePerFilePostcssConfig(root, true, []);
    try {
      const config = await resolveConfig(
        {
          root,
          configFile: false,
          logLevel: "silent",
          css: { postcss: perFile?.config as PostcssOption },
        },
        "serve",
      );
      const { code } = await preprocessCSS(
        ".x { color: red; }",
        path.join(root, "styles/symlinked/x.css"),
        config,
      );
      expect(code).toMatch(/color\s*:\s*lime/);
    } finally {
      await perFile?.close();
    }
  });
});

describe("experimental.turbopackLocalPostcssConfig: true, source maps", () => {
  // styles/sourcemap's plugin turns `color: red` seagreen when PostCSS was
  // asked for a source map, and salmon otherwise.
  const root = path.resolve(import.meta.dirname, "fixtures/app-postcss-local-configs");

  it.each([
    [true, /color\s*:\s*seagreen/],
    [false, /color\s*:\s*salmon/],
  ])(
    "passes the selected plugins Vite's map option (CSS source maps: %s)",
    async (css, expected) => {
      const perFile = resolvePerFilePostcssConfig(root, true, []);
      try {
        const config = await resolveConfig(
          {
            root,
            configFile: false,
            logLevel: "silent",
            dev: { sourcemap: { css } },
            css: { postcss: perFile?.config as PostcssOption },
          },
          "serve",
        );
        const { code } = await preprocessCSS(
          ".x { color: red; }",
          path.join(root, "styles/sourcemap/x.css"),
          config,
        );
        expect(code).toMatch(expected);
      } finally {
        await perFile?.close();
      }
    },
  );
});

describe("experimental.turbopackLocalPostcssConfig: true, production build", () => {
  let dir: string;
  const outDirs: string[] = [];
  let css: string;
  let firstBuildLoads: unknown;

  /** Builds the app, and counts how many times styles/dir1's config loads. */
  async function buildCss(): Promise<string> {
    const counter = globalThis as { __dir1PostcssConfigLoads?: number };
    counter.__dir1PostcssConfigLoads = 0;
    const serverEntry = await buildAppFixture(dir);
    const outDir = path.dirname(path.dirname(serverEntry));
    outDirs.push(outDir);
    return readBuiltCss(outDir);
  }

  async function readBuiltCss(outDir: string): Promise<string> {
    const cssDir = path.join(outDir, "client/_next/static/css");
    const cssFiles = (await fs.readdir(cssDir)).filter((file) => file.endsWith(".css"));
    return (
      await Promise.all(cssFiles.map((file) => fs.readFile(path.join(cssDir, file), "utf8")))
    ).join("\n");
  }

  beforeAll(async () => {
    dir = await createIsolatedFixture(
      path.resolve(import.meta.dirname, "./fixtures/app-postcss-local-configs"),
      "vinext-app-postcss-local-configs-build-",
    );
    css = await buildCss();
    firstBuildLoads = (globalThis as { __dir1PostcssConfigLoads?: number })
      .__dir1PostcssConfigLoads;
  }, 120_000);

  afterAll(async () => {
    delete (globalThis as { __dir1PostcssConfigLoads?: number }).__dir1PostcssConfigLoads;
    for (const outDir of outDirs) await fs.rm(outDir, { recursive: true, force: true });
    if (dir) removeIsolatedFixtureSync(dir);
  });

  it("emits each directory's transform and the root config's", () => {
    expect(css).toMatch(/color\s*:\s*(blue|#00f)/);
    expect(css).toMatch(/color\s*:\s*(purple|#800080)/);
    expect(css).toMatch(/background-color\s*:\s*green/);
    expect(css).toMatch(/background-color\s*:\s*red/);
    expect(css).toMatch(/color\s*:\s*orange/);
  });

  it("loads a config again in each environment build", () => {
    // @vitejs/plugin-rsc builds rsc, ssr, rsc, client and ssr one after
    // another. The configs are dropped once no environment is building.
    expect(firstBuildLoads).toBeGreaterThan(1);
  });

  it("loads an edited config again in a later build in the same process", async () => {
    // Programmatic builds don't have to exit after buildApp(). The configs a
    // build loaded are dropped once no environment is building, so the next
    // build reads styles/dir1's config from its file again.
    const configPath = path.join(dir, "styles/dir1/postcss.config.js");
    const source = await fs.readFile(configPath, "utf8");
    await fs.writeFile(configPath, source.replace('color: "blue"', 'color: "lime"'));
    const rebuilt = await buildCss();
    expect(rebuilt).toMatch(/color\s*:\s*(lime|#0f0)/);
    expect(rebuilt).not.toMatch(/color\s*:\s*(blue|#00f)/);
    expect((globalThis as { __dir1PostcssConfigLoads?: number }).__dir1PostcssConfigLoads).toBe(
      firstBuildLoads,
    );
  }, 120_000);

  it("loads an edited config again after a failed build in the same process", async () => {
    // A failed buildApp() runs none of its cleanup. styles/dir1's config
    // loads, then its plugin fails the build; a retry, on the same builder or
    // a new one, reads the file again.
    const configPath = path.join(dir, "styles/dir1/postcss.config.js");
    const source = await fs.readFile(configPath, "utf8");
    const pluginCall = /require\("\.\.\/postcss-plugin\.js"\)\(\{ color: "\w+" \}\)/;
    expect(source).toMatch(pluginCall);
    await fs.writeFile(
      configPath,
      source.replace(
        pluginCall,
        '{ postcssPlugin: "fail", Once() { throw new Error("dir1 plugin failed"); } }',
      ),
    );
    // The retry calls buildApp() again on the same builder, and on a new one.
    const { builder, outDir } = await createAppFixtureBuilder(dir);
    outDirs.push(outDir);
    const counter = globalThis as { __dir1PostcssConfigLoads?: number };
    counter.__dir1PostcssConfigLoads = 0;
    await expect(builder.buildApp()).rejects.toThrow(/dir1 plugin failed/);
    expect(counter.__dir1PostcssConfigLoads).toBe(1);

    await fs.writeFile(
      configPath,
      source.replace(pluginCall, 'require("../postcss-plugin.js")({ color: "fuchsia" })'),
    );
    counter.__dir1PostcssConfigLoads = 0;
    await builder.buildApp();
    expect(await readBuiltCss(outDir)).toMatch(/color\s*:\s*(fuchsia|#f0f|#ff00ff)/);
    expect(counter.__dir1PostcssConfigLoads).toBe(firstBuildLoads);

    await fs.writeFile(
      configPath,
      source.replace(
        pluginCall,
        '{ postcssPlugin: "fail", Once() { throw new Error("dir1 plugin failed"); } }',
      ),
    );
    await expect(buildCss()).rejects.toThrow(/dir1 plugin failed/);
    await fs.writeFile(
      configPath,
      source.replace(pluginCall, 'require("../postcss-plugin.js")({ color: "teal" })'),
    );
    const rebuilt = await buildCss();
    expect(rebuilt).toMatch(/color\s*:\s*(teal|#008080)/);
    expect(counter.__dir1PostcssConfigLoads).toBe(firstBuildLoads);
  }, 180_000);

  it("loads an edited config again when a failed environment build is retried", async () => {
    // builder.build(environment) runs no buildApp hook; Rolldown runs the
    // failed build's closeBundle.
    const configPath = path.join(dir, "styles/dir1/postcss.config.js");
    const source = await fs.readFile(configPath, "utf8");
    const pluginCall = /require\("\.\.\/postcss-plugin\.js"\)\(\{ color: "\w+" \}\)/;
    await fs.writeFile(
      configPath,
      source.replace(
        pluginCall,
        '{ postcssPlugin: "fail", Once() { throw new Error("dir1 plugin failed"); } }',
      ),
    );
    const { builder, outDir } = await createAppFixtureBuilder(dir);
    outDirs.push(outDir);
    const counter = globalThis as { __dir1PostcssConfigLoads?: number };
    counter.__dir1PostcssConfigLoads = 0;
    await expect(builder.build(builder.environments.rsc)).rejects.toThrow(/dir1 plugin failed/);
    expect(counter.__dir1PostcssConfigLoads).toBe(1);

    await fs.writeFile(
      configPath,
      source.replace(pluginCall, 'require("../postcss-plugin.js")({ color: "olive" })'),
    );
    counter.__dir1PostcssConfigLoads = 0;
    await builder.build(builder.environments.rsc);
    expect(counter.__dir1PostcssConfigLoads).toBe(1);
  }, 120_000);

  it("drops the configs after each build when the builder shares plugins", async () => {
    // With `builder.sharedPlugins` (and no `sharedConfigBuild`), Vite runs
    // each environment's config hooks on plugin instances of its own, then
    // replaces them with the top-level ones before configResolved. The
    // configs each environment loaded are still dropped once no environment
    // is building, so the next build on the same builder reads an edited
    // config from its file.
    const configPath = path.join(dir, "styles/dir1/postcss.config.js");
    const source = await fs.readFile(configPath, "utf8");
    const pluginCall = /require\("\.\.\/postcss-plugin\.js"\)\(\{ color: "\w+" \}\)/;
    expect(source).toMatch(pluginCall);
    await fs.writeFile(
      configPath,
      source.replace(pluginCall, 'require("../postcss-plugin.js")({ color: "maroon" })'),
    );
    const { builder, outDir } = await createAppFixtureBuilder(dir, undefined, {
      sharedPlugins: true,
    });
    outDirs.push(outDir);
    const counter = globalThis as { __dir1PostcssConfigLoads?: number };
    counter.__dir1PostcssConfigLoads = 0;
    await builder.buildApp();
    expect(await readBuiltCss(outDir)).toMatch(/color\s*:\s*(maroon|#800000)/);
    const sharedBuildLoads = counter.__dir1PostcssConfigLoads;
    expect(sharedBuildLoads).toBeGreaterThan(1);

    await fs.writeFile(
      configPath,
      source.replace(pluginCall, 'require("../postcss-plugin.js")({ color: "indigo" })'),
    );
    counter.__dir1PostcssConfigLoads = 0;
    // The output directory is outside the root, so Vite doesn't empty it.
    await fs.rm(path.join(outDir, "client/_next/static/css"), { recursive: true });
    await builder.buildApp();
    const rebuilt = await readBuiltCss(outDir);
    expect(rebuilt).toMatch(/color\s*:\s*(indigo|#4b0082)/);
    expect(rebuilt).not.toMatch(/color\s*:\s*(maroon|#800000)/);
    expect(counter.__dir1PostcssConfigLoads).toBe(sharedBuildLoads);
  }, 180_000);

  it("loads an edited config again when an environment is built after a failed buildApp()", async () => {
    // Vite runs no hook when buildApp() rejects, and builder.build(environment)
    // runs no buildApp hook either.
    const configPath = path.join(dir, "styles/dir1/postcss.config.js");
    const source = await fs.readFile(configPath, "utf8");
    const pluginCall = /require\("\.\.\/postcss-plugin\.js"\)\(\{ color: "\w+" \}\)/;
    await fs.writeFile(
      configPath,
      source.replace(
        pluginCall,
        '{ postcssPlugin: "fail", Once() { throw new Error("dir1 plugin failed"); } }',
      ),
    );
    const { builder, outDir } = await createAppFixtureBuilder(dir);
    outDirs.push(outDir);
    const counter = globalThis as { __dir1PostcssConfigLoads?: number };
    counter.__dir1PostcssConfigLoads = 0;
    await expect(builder.buildApp()).rejects.toThrow(/dir1 plugin failed/);

    await fs.writeFile(
      configPath,
      source.replace(pluginCall, 'require("../postcss-plugin.js")({ color: "navy" })'),
    );
    counter.__dir1PostcssConfigLoads = 0;
    await builder.build(builder.environments.rsc);
    expect(counter.__dir1PostcssConfigLoads).toBe(1);
  }, 120_000);
});

describe("TypeScript per-directory config, loaded by published vinext", () => {
  // Vitest routes vinext's own `import()` through Vite, which transpiles any
  // TypeScript and would hide a native import Node rejects (enums,
  // extensionless imports). This runs the dist build in a plain Node process.
  const distPostcss = path.resolve(
    import.meta.dirname,
    "../packages/vinext/dist/plugins/postcss.js",
  );
  const fixture = path.resolve(import.meta.dirname, "fixtures/app-postcss-local-configs");

  it("applies TypeScript configs Node can't run, ES module and CommonJS", async () => {
    // styles/dir3's config imports `./color` without an extension, and an enum
    // through it. styles/dir5's `.cts` config uses `require` and
    // `module.exports`, and styles/dir6's sets `exports.plugins`. styles/dir7's
    // `.ts` config has its own local binding named `exports`, and styles/dir9's
    // imports one. styles/dir10's `.cts` config sets `exports.plugins ??= []`.
    // styles/dir11's `.mjs` config imports a TypeScript module with an enum.
    // styles/dir12's `.ts` config has its own `module` binding.
    // styles/dir13's `.cts` config fills `exports` with `Object.assign`, beside
    // a comment and nested scopes that bind `exports`; styles/dir14's defines
    // a non-enumerable property on `module.exports`.
    if (!existsSync(distPostcss)) throw new Error("Build vinext first: vp run vinext#build");
    const script = `
import path from "node:path";
import { preprocessCSS, resolveConfig } from "vite";
import { resolvePerFilePostcssConfig } from ${JSON.stringify(pathToFileURL(distPostcss).href)};
const root = ${JSON.stringify(fixture)};
const config = await resolveConfig(
  {
    root,
    configFile: false,
    logLevel: "silent",
    css: { postcss: resolvePerFilePostcssConfig(root, true, []).config },
  },
  "serve",
);
const compile = async (dir) =>
  (await preprocessCSS(".x { color: red; }", path.join(root, "styles", dir, "x.css"), config)).code;
console.log(
  "css:" +
    JSON.stringify({
      dir3: await compile("dir3"),
      dir5: await compile("dir5"),
      dir6: await compile("dir6"),
      dir7: await compile("dir7"),
      dir9: await compile("dir9"),
      dir10: await compile("dir10"),
      dir11: await compile("dir11"),
      dir12: await compile("dir12"),
      dir13: await compile("dir13"),
      dir14: await compile("dir14"),
    }),
);
`;
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "--eval", script],
      { cwd: path.resolve(import.meta.dirname, ".."), timeout: 50_000 },
    );
    const line = stdout.split("\n").find((candidate) => candidate.startsWith("css:"));
    expect(line, stdout).toBeDefined();
    const css = JSON.parse(line!.slice("css:".length));
    expect(css.dir3).toMatch(/color\s*:\s*orange/);
    expect(css.dir5).toMatch(/color\s*:\s*teal/);
    expect(css.dir6).toMatch(/color\s*:\s*navy/);
    expect(css.dir7).toMatch(/color\s*:\s*olive/);
    expect(css.dir9).toMatch(/color\s*:\s*silver/);
    expect(css.dir10).toMatch(/color\s*:\s*maroon/);
    expect(css.dir11).toMatch(/color\s*:\s*coral/);
    expect(css.dir12).toMatch(/color\s*:\s*gold/);
    expect(css.dir13).toMatch(/color\s*:\s*plum/);
    expect(css.dir14).toMatch(/color\s*:\s*sienna/);
  }, 60_000);

  it("lets a TypeScript config's plugin import a module when PostCSS runs it", async () => {
    // styles/dir8's `.mts` config, which Node can run, imports `./helper.ts`
    // from its plugin's `Once` hook, after the config has loaded. `close()`
    // closes the runner it loaded through; the config loads again after it.
    // So does styles/reload-js's CommonJS `.js` config, which Node imports
    // natively and caches.
    if (!existsSync(distPostcss)) throw new Error("Build vinext first: vp run vinext#build");
    const script = `
import path from "node:path";
import { preprocessCSS, resolveConfig } from "vite";
import { resolvePerFilePostcssConfig } from ${JSON.stringify(pathToFileURL(distPostcss).href)};
const root = ${JSON.stringify(fixture)};
const perFile = resolvePerFilePostcssConfig(root, true, []);
const config = await resolveConfig(
  { root, configFile: false, logLevel: "silent", css: { postcss: perFile.config } },
  "serve",
);
const compile = async (dir) => {
  try {
    return (await preprocessCSS(".x { color: red; }", path.join(root, "styles", dir, "x.css"), config)).code;
  } catch (error) {
    return String(error?.message ?? error);
  }
};
const first = await compile("dir8");
const firstJs = await compile("reload-js");
await perFile.close();
const afterClose = await compile("dir8");
const afterCloseJs = await compile("reload-js");
console.log(
  "css:" +
    JSON.stringify({
      first,
      afterClose,
      loads: globalThis.__dir8PostcssConfigLoads,
      firstJs,
      afterCloseJs,
      jsLoads: globalThis.__reloadJsPostcssConfigLoads,
    }),
);
`;
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "--eval", script],
      { cwd: path.resolve(import.meta.dirname, ".."), timeout: 50_000 },
    );
    const line = stdout.split("\n").find((candidate) => candidate.startsWith("css:"));
    expect(line, stdout).toBeDefined();
    const { first, afterClose, loads, firstJs, afterCloseJs, jsLoads } = JSON.parse(
      line!.slice("css:".length),
    );
    expect(first).toMatch(/color\s*:\s*navy/);
    expect(afterClose).toMatch(/color\s*:\s*navy/);
    expect(loads).toBe(2);
    expect(firstJs).toMatch(/color\s*:\s*tan/);
    expect(afterCloseJs).toMatch(/color\s*:\s*tan/);
    expect(jsLoads).toBe(2);
  }, 60_000);

  it("runs a TypeScript config that throws once, and reports its error", async () => {
    // TypeScript configs go through one loader, so a config that fails while
    // it runs isn't run a second time by another.
    if (!existsSync(distPostcss)) throw new Error("Build vinext first: vp run vinext#build");
    const script = `
import path from "node:path";
import { preprocessCSS, resolveConfig } from "vite";
import { resolvePerFilePostcssConfig } from ${JSON.stringify(pathToFileURL(distPostcss).href)};
const root = ${JSON.stringify(fixture)};
const config = await resolveConfig(
  {
    root,
    configFile: false,
    logLevel: "silent",
    css: { postcss: resolvePerFilePostcssConfig(root, true, []).config },
  },
  "serve",
);
let message = "no error";
try {
  await preprocessCSS(".x { color: red; }", path.join(root, "styles/throwing-config/x.css"), config);
} catch (error) {
  message = String(error?.message ?? error);
}
console.log("result:" + JSON.stringify({ runs: globalThis.__postcssConfigRuns, message }));
`;
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "--eval", script],
      { cwd: path.resolve(import.meta.dirname, ".."), timeout: 50_000 },
    );
    const line = stdout.split("\n").find((candidate) => candidate.startsWith("result:"));
    expect(line, stdout).toBeDefined();
    const { runs, message } = JSON.parse(line!.slice("result:".length));
    expect(runs).toBe(1);
    expect(message).toContain("postcss config failed while running");
  }, 60_000);
});

describe("default mode: root PostCSS config present", () => {
  let dir: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    // The same app without the flag: next.config.js is replaced by `{}`.
    ({ dir, server, baseUrl } = await startServer("app-postcss-local-configs", {}));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (dir) removeIsolatedFixtureSync(dir);
  });

  it("applies the root config, not the directory's", async () => {
    const css = await fetchCss(baseUrl, "styles/dir1/style01.module.css");
    expect(css).toMatch(/background-color\s*:\s*green/);
    expect(css).toMatch(TEXT_RED);
  });
});

describe("default mode: root PostCSS config Vite doesn't search for", () => {
  // Turbopack finds `postcss.config.json` and `.config/postcssrc*`;
  // postcss-load-config, which Vite uses, finds neither. Each root in
  // tests/fixtures/postcss-root-config-names has one.
  const fixture = path.resolve(import.meta.dirname, "fixtures/postcss-root-config-names");

  it.each([
    ["json", /color\s*:\s*indigo/],
    ["config-dir", /color\s*:\s*coral/],
  ])("applies the root config of %s", async (name, expected) => {
    const root = path.join(fixture, name);
    const config = await resolveConfig(
      {
        root,
        configFile: false,
        logLevel: "silent",
        css: { postcss: resolvePerFilePostcssConfig(root, false, [])?.config as PostcssOption },
      },
      "serve",
    );
    const { code } = await preprocessCSS(
      ".x { color: red; }",
      path.join(root, "styles/x.css"),
      config,
    );
    expect(code).toMatch(expected);
  });
});

describe("experimental.turbopackLocalPostcssConfig: true, parent package.json postcss key", () => {
  // tests/fixtures/postcss-root-config-names/ancestor-package-key has a
  // package.json with a `postcss` key; its `project` directory, the project
  // root, has no config. Turbopack reads the `postcss` key only in the project
  // root's package.json (`find_context_file_or_package_key`), and parents'
  // config files by name only (`find_context_file`), so no config applies.
  const root = path.resolve(
    import.meta.dirname,
    "fixtures/postcss-root-config-names/ancestor-package-key/project",
  );

  it("doesn't apply a parent package.json's postcss key", async () => {
    const perFile = resolvePerFilePostcssConfig(root, true, []);
    try {
      const config = await resolveConfig(
        {
          root,
          configFile: false,
          logLevel: "silent",
          css: { postcss: perFile?.config as PostcssOption },
        },
        "serve",
      );
      const { code } = await preprocessCSS(
        ".x { color: red; }",
        path.join(root, "styles/x.css"),
        config,
      );
      expect(code).toMatch(/color\s*:\s*red/);
    } finally {
      await perFile?.close();
    }
  });
});

describe("experimental.turbopackLocalPostcssConfig: true, root configs Vite and Turbopack order differently", () => {
  // tests/fixtures/postcss-root-config-names/vite-order has both
  // `.postcssrc.js` (crimson), which Turbopack's search picks, and
  // `.postcssrc.ts` (teal), which Vite's picks. styles/local/mixed.css
  // selects styles/local's config (gold) and @imports styles/shared.css, which
  // selects the root's, so the inlined tree keeps the config Vite applied
  // before per-file selection.
  const root = path.resolve(import.meta.dirname, "fixtures/postcss-root-config-names/vite-order");

  it("falls back to the root config Vite's search picks", async () => {
    const perFile = resolvePerFilePostcssConfig(root, true, []);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = await resolveConfig(
        {
          root,
          configFile: false,
          logLevel: "silent",
          css: { postcss: perFile?.config as PostcssOption },
        },
        "serve",
      );
      const file = path.join(root, "styles/local/mixed.css");
      const { code } = await preprocessCSS(await fs.readFile(file, "utf8"), file, config);
      expect(code).toMatch(/\.shared\s*\{\s*color\s*:\s*teal/);
      expect(code).toMatch(/\.local\s*\{\s*color\s*:\s*teal/);
    } finally {
      warn.mockRestore();
      await perFile?.close();
    }
  });
});

describe("default mode: no root PostCSS config", () => {
  let dir: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ dir, server, baseUrl } = await startServer("app-postcss-local-config-fallback"));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (dir) removeIsolatedFixtureSync(dir);
  });

  it("falls back to the stylesheet directory's PostCSS config", async () => {
    const css = await fetchCss(baseUrl, "styles/dir1/style01.module.css");
    expect(css).toMatch(/color\s*:\s*(blue|#00f)/);
    expect(css).not.toMatch(TEXT_RED);
  });
});
