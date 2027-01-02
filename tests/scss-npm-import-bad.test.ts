/**
 * Ported from Next.js: test/e2e/app-dir/scss/npm-import-bad/npm-import-bad.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/scss/npm-import-bad/npm-import-bad.test.ts
 *
 * The other cases are vinext's own: more request shapes of an unresolved CSS
 * `@import`, the dev server, and what must not change.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createBuilder, createServer, type Logger } from "vite";
import { afterEach, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixture } from "./helpers.js";

const FIXTURE = path.resolve(import.meta.dirname, "fixtures/pages-scss-npm-import-bad");
const DOCS = "https://nextjs.org/docs/messages/module-not-found";

let root: string | undefined;

afterEach(async () => {
  if (root) await removeIsolatedFixture(root);
  root = undefined;
});

/** The fixture with `files` written over it, `_app.js` importing `entry`. */
async function project(files: Record<string, string> = {}, entry = "global.scss"): Promise<string> {
  root = await createIsolatedFixture(FIXTURE, "vinext-css-import-");
  const app = path.join(root, "pages/_app.js");
  await fs.writeFile(app, (await fs.readFile(app, "utf8")).replace("global.scss", entry));
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content);
  }
  return root;
}

function collectingLogger(logged: string[]): Logger {
  const log = (msg: string) => void logged.push(msg);
  return {
    info: log,
    warn: log,
    warnOnce: log,
    error: log,
    clearScreen: () => {},
    hasErrorLogged: () => false,
    hasWarned: false,
  };
}

async function build(projectRoot: string): Promise<{ error: string; output: string; css: string }> {
  const logged: string[] = [];
  const outDir = path.join(projectRoot, "dist");
  let error = "";
  try {
    const builder = await createBuilder({
      root: projectRoot,
      configFile: false,
      plugins: [vinext({ appDir: projectRoot })],
      build: { outDir },
      customLogger: collectingLogger(logged),
    });
    await builder.buildApp();
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }
  let css = "";
  if (!error) {
    const entries = await fs.readdir(outDir, { recursive: true });
    for (const file of entries.filter((name) => name.endsWith(".css"))) {
      css += await fs.readFile(path.join(outDir, file), "utf8");
    }
  }
  return { error, output: logged.join("\n"), css: css.replace(/\s+/g, "") };
}

function moduleNotFound(importer: string, request: string): string {
  return `${importer}\nModule not found: Can't resolve '${request}'\n\n${DOCS}`;
}

describe("unresolved CSS @import", () => {
  it("fails the build with Next.js's Module not found message", async () => {
    const { error } = await build(await project());

    expect(error).toMatch(/Can't resolve '[^']*?nprogress[^']*?'/);
    expect(error).toMatch(/Build failed|Build error occurred/);
    expect(error).toContain(moduleNotFound("./styles/global.scss", "nprogress/nprogress.css"));
    expect(error).not.toContain("ENOENT");
    // Rolldown prints the stack after the message: don't repeat it there.
    expect(error.match(/Module not found/g)).toHaveLength(1);
  });

  it.each([
    ["a relative request", "global.scss", '@import "./missing.css";', "./missing.css"],
    ["an extensionless package", "global.css", '@import "pkg-nope";', "pkg-nope"],
    ["an alias-shaped request", "global.scss", '@import "@/styles/x.css";', "@/styles/x.css"],
    ["an absolute path", "global.css", '@import "/abs/missing.css";', "/abs/missing.css"],
    ["url() with a media query", "global.css", "@import url(nope.css) screen;", "nope.css"],
    ["a CSS Module's request", "page.module.css", '@import "./missing.css";', "./missing.css"],
    [
      "a request with no space, as compressed Sass writes it",
      "global.css",
      '@import"a.css";',
      "a.css",
    ],
    ["a .sass importer", "global.sass", "@import url(nope.css)", "nope.css"],
    [
      "a request after a commented-out one",
      "global.css",
      '/* @import "./nope.css"; */\n@import "nope.css";',
      "nope.css",
    ],
  ])("names %s as written", async (_name, entry, source, request) => {
    const { error } = await build(await project({ [`styles/${entry}`]: source }, entry));

    expect(error).toContain(moduleNotFound(`./styles/${entry}`, request));
    expect(error).not.toContain("ENOENT");
  });

  it("names the imported stylesheet that holds the unresolved request", async () => {
    const files = {
      "styles/global.css": '@import "./inner.css";',
      "styles/inner.css": '@import "missing-pkg/x.css";',
    };
    const { error } = await build(await project(files, "global.css"));

    expect(error).toContain(moduleNotFound("./styles/inner.css", "missing-pkg/x.css"));
  });

  it("names the Sass entry for a request written in a partial it uses", async () => {
    const files = {
      "styles/global.scss": '@use "partial";',
      "styles/_partial.scss": '@import "nope.css";',
    };
    const { error } = await build(await project(files));

    expect(error).toContain(moduleNotFound("./styles/global.scss", "nope.css"));
  });

  it.each([
    ["global.scss", "@import 'nprogress/nprogress.css';", "nprogress/nprogress.css"],
    ["global.css", '@import "./missing.css";', "./missing.css"],
  ])("fails a Lightning CSS build of %s with the same message", async (entry, source, request) => {
    const files = {
      [`styles/${entry}`]: source,
      "next.config.mjs": "export default { experimental: { useLightningcss: true } };",
    };
    const { error } = await build(await project(files, entry));

    expect(error).toContain(moduleNotFound(`./styles/${entry}`, request));
    expect(error).not.toContain("ENOENT");
  });

  it("fails a dev server transform with the same message", async () => {
    const projectRoot = await project();
    const server = await createServer({
      root: projectRoot,
      configFile: false,
      plugins: [vinext({ appDir: projectRoot })],
      server: { middlewareMode: true, ws: false },
      customLogger: collectingLogger([]),
    });
    try {
      for (const name of ["client", "ssr"]) {
        await expect(
          server.environments[name].transformRequest("/styles/global.scss?direct"),
        ).rejects.toThrow(moduleNotFound("./styles/global.scss", "nprogress/nprogress.css"));
      }
    } finally {
      await server.close();
    }
  });

  it("leaves imports that resolve, including Sass load paths, unchanged", async () => {
    const files = {
      "styles/global.scss":
        '@import "vars";\n@import "./local.css";\n@import "pkg-ok/a.css";\nbody { color: $c; }',
      "styles/local.css": ".local { color: blue; }",
      "styles/node_modules/pkg-ok/package.json": '{ "name": "pkg-ok" }',
      "styles/node_modules/pkg-ok/a.css": ".from-package { color: lime; }",
      "shared/_vars.scss": "$c: red;",
      "next.config.mjs": `import { fileURLToPath } from "node:url";
        const shared = fileURLToPath(new URL("./shared", import.meta.url));
        export default { sassOptions: { loadPaths: [shared] } };`,
    };
    const { error, css } = await build(await project(files));

    expect(error).toBe("");
    expect(css).toContain(".local{");
    expect(css).toContain(".from-package{");
    expect(css).toContain("body{color:red");
    expect(css).not.toContain("@import");
  });

  it("keeps an unresolved url() a warning", async () => {
    const files = { "styles/global.scss": "body { background: url(./missing.png); }" };
    const { error, output } = await build(await project(files));

    expect(error).toBe("");
    expect(output).toContain("missing.png");
    expect(output).toContain("didn't resolve at build time");
  });

  it("does not rewrite a missing file that is not an @import target", async () => {
    const files = {
      "styles/global.css": '@import "./local.css";',
      "styles/local.css": ".local { color: blue; }",
      "postcss.config.cjs": `module.exports = { plugins: [{ postcssPlugin: "reads-a-file", Once() {
        require("node:fs").readFileSync("missing-plugin-input.txt");
      } }] };`,
    };
    const { error } = await build(await project(files, "global.css"));

    expect(error).toContain("ENOENT");
    expect(error).toContain("missing-plugin-input.txt");
    expect(error).not.toContain("Module not found");
  });
});
