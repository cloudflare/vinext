// https://github.com/cloudflare/vinext/issues/5561
//
// @vitejs/plugin-rsc prefixes `/* #__PURE__ */` to the expression vinext's
// "use cache" transform returns for each cache function. When that expression
// is not a call, the annotation is invalid and Rolldown reports
// INVALID_ANNOTATION for a file the source never annotated.
//
// Rolldown only reports INVALID_ANNOTATION for files inside `cwd` and outside
// `node_modules`, so the checked-in fixture is built in place (output goes to a
// temporary directory) rather than from an isolated copy in the OS temp dir.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { testCacheDir } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-cache-components-static");

describe('inline "use cache" production build', () => {
  let outDir = "";

  afterAll(async () => {
    if (outDir) await fs.rm(outDir, { recursive: true, force: true });
  });

  it("emits no INVALID_ANNOTATION warning for the hoisted cache function", async () => {
    outDir = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-use-cache-pure-"));

    const logs: string[] = [];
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

    expect(logs.filter((message) => message.includes("#__PURE__"))).toEqual([]);
  }, 180_000);
});
