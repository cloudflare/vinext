// https://github.com/cloudflare/vinext/issues/5561
//
// @vitejs/plugin-rsc prefixes `/* #__PURE__ */` to the expression vinext's
// "use cache" transform returns for each cache function. That expression must
// be a call: before anything else the annotation is invalid and Rolldown
// reports INVALID_ANNOTATION for a file the source never annotated. And since
// Rolldown then drops the call when its result is unused, the React
// registration must not be that call.
//
// Rolldown only reports INVALID_ANNOTATION for files inside `cwd` and outside
// `node_modules`, so the checked-in fixture is built in place (output goes to a
// temporary directory) rather than from an isolated copy in the OS temp dir.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { testCacheDir } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-cache-components-static");

describe('"use cache" production build', () => {
  let outDir = "";
  const logs: string[] = [];

  beforeAll(async () => {
    outDir = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-use-cache-pure-"));
    const builder = await createBuilder({
      root: FIXTURE_DIR,
      cacheDir: testCacheDir(FIXTURE_DIR),
      configFile: false,
      logLevel: "silent",
      plugins: [
        vinext({
          appDir: FIXTURE_DIR,
          rscOutDir: path.join(outDir, "server"),
          ssrOutDir: path.join(outDir, "server", "ssr"),
          clientOutDir: path.join(outDir, "client"),
        }),
      ],
      build: {
        rollupOptions: {
          onLog(level, log, handler) {
            if (log.code === "INVALID_ANNOTATION") logs.push(log.message);
            handler(level, log);
          },
        },
      },
    });
    await builder.buildApp();
  }, 180_000);

  afterAll(async () => {
    if (outDir) await fs.rm(outDir, { recursive: true, force: true });
  });

  it("emits no INVALID_ANNOTATION warning for the generated cache functions", () => {
    expect(logs.filter((message) => message.includes("#__PURE__"))).toEqual([]);
  });

  // app/client-imported-cache/cached.ts has a specifier and a default export,
  // which only a Client Component imports. The RSC bundle reaches them only
  // through their secure exports, so the wrapper bindings plugin-rsc assigns
  // the pure-annotated expression to are unused there.
  it("keeps the React registration of client-imported specifier and default exports", async () => {
    const serverDir = path.join(outDir, "server");
    const files = (await fs.readdir(serverDir, { recursive: true })).filter((file) =>
      file.endsWith(".js"),
    );
    const chunks: string[] = [];
    for (const file of files) {
      const code = await fs.readFile(path.join(serverDir, file), "utf8");
      if (code.includes("client-specifier-cache:")) chunks.push(file);
    }
    expect(chunks).toHaveLength(1);

    const mod: Record<string, unknown> = await import(
      pathToFileURL(path.join(serverDir, chunks[0])).href
    );
    const secureExports = Object.entries(mod).filter(([name]) =>
      name.startsWith("$$vinext_cache_"),
    );
    expect(secureExports).toHaveLength(2);
    for (const [name, fn] of secureExports) {
      expect(typeof fn).toBe("function");
      expect(Reflect.get(fn as object, "$$typeof")).toBe(Symbol.for("react.server.reference"));
      const id = Reflect.get(fn as object, "$$id");
      expect(id).toMatch(/^[0-9a-f]{12}#/);
      expect(String(id).slice(13)).toBe(name);
    }
  });
});
