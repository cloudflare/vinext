/**
 * Ported from Next.js:
 * test/e2e/app-dir/non-root-project-monorepo/apps/web/app/source-maps-{rsc,ssr,client}/page.tsx
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/non-root-project-monorepo/apps/web/app/source-maps-rsc/page.tsx
 *
 * A `require()` inside a function body runs only when that function is
 * called. webpack and Turbopack keep it a runtime call, so a required module
 * that throws on evaluation (`app/separate-file.ts`) never runs when the
 * function is not called, and `next build` (prerender included) succeeds and
 * every page renders.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(import.meta.dirname, "../packages/vinext/dist/cli.js");
const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-lazy-require");
const NODE_MODULES_DIR = path.resolve(import.meta.dirname, "fixtures/app-basic/node_modules");

describe("require() inside a function, in a production build", () => {
  let root: string;
  let output = "";
  let buildFailed = false;
  let files: string[] = [];

  function prerenderedHtml(route: string): string {
    const htmlFile = files.find(
      (file) => file.endsWith(`${route}.html`) && !file.includes("node_modules"),
    );
    expect(htmlFile, `/${route} was not prerendered\n${output}`).toBeDefined();
    return fs.readFileSync(path.join(root, htmlFile!), "utf8");
  }

  beforeAll(async () => {
    root = await createIsolatedFixture(
      FIXTURE_DIR,
      "vinext-lazy-require-",
      undefined,
      NODE_MODULES_DIR,
    );
    try {
      const result = await execFileAsync(process.execPath, [CLI_PATH, "build"], {
        cwd: root,
        env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      output = `${result.stdout}\n${result.stderr}`;
    } catch (error) {
      const failed = error as { stdout?: string; stderr?: string };
      output = `${failed.stdout ?? ""}\n${failed.stderr ?? ""}`;
      buildFailed = true;
    }
    files = fs.readdirSync(root, { recursive: true }).map(String);
  }, 150_000);

  afterAll(() => {
    if (root) removeIsolatedFixtureSync(root);
  });

  it("builds without evaluating the module a never-called function requires", () => {
    const errorLines = output
      .split("\n")
      .filter((line) => /error/i.test(line) && !/^\s+at /.test(line))
      .join("\n");
    expect(errorLines, "the build evaluated the lazily required module").not.toContain(
      "Expected error",
    );
    expect(buildFailed, errorLines).toBe(false);
  });

  it("prerenders the server, SSR and client pages", () => {
    for (const variant of ["rsc", "ssr", "client"]) {
      expect(prerenderedHtml(`source-maps-${variant}`)).toContain("Hello Source Maps");
    }
  });

  it("keeps the required module out of the client bundle when the call is dead", () => {
    const clientFiles = files.filter(
      (file) => file.startsWith(path.join("dist", "client")) && file.endsWith(".js"),
    );
    expect(clientFiles.length).toBeGreaterThan(0);
    for (const file of clientFiles) {
      expect(fs.readFileSync(path.join(root, file), "utf8"), file).not.toContain("Expected error");
    }
  });

  it("prerenders a page whose function is kept in the bundle but never called", () => {
    expect(prerenderedHtml("require-uncalled")).toContain("Hello Lazy Require");
  });

  it("loads the required module under the require condition when the function runs", () => {
    expect(prerenderedHtml("require-on-call")).toMatch(/<p id="condition">require<\/p>/);
  });

  it("keeps commented and escaped require() calls lazy, and every form on the require condition", () => {
    // Commented and unicode-escaped calls stay lazy like plain ones; an
    // optional call is still hoisted, but keeps the `require` condition.
    expect(prerenderedHtml("require-forms")).toMatch(/<p id="forms">require,require,require<\/p>/);
  });
});
