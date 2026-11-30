import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";

// Ported from Next.js: test/e2e/instrumentation-hook/with-esm-import. An ES
// module may call require() in a branch the NEXT_RUNTIME define makes dead;
// Next.js's bundler drops the branch before resolving what it requires, so a
// module that doesn't exist never fails the build.

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function writeFixtureFile(root: string, filePath: string, content: string): void {
  const absolutePath = path.join(root, filePath);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  fs.writeFileSync(absolutePath, content);
}

describe("require() in a dead branch of a project ES module", () => {
  it("builds without resolving it", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-esm-dead-require-"));
    roots.push(root);
    fs.symlinkSync(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(root, "node_modules"),
      "dir",
    );
    writeFixtureFile(
      root,
      "package.json",
      JSON.stringify({ name: "esm-dead-require", private: true, type: "module" }),
    );
    writeFixtureFile(root, "pages/index.js", "export default function Home() { return null; }\n");
    writeFixtureFile(
      root,
      "instrumentation.js",
      `export async function register() {
  if (process.env.NEXT_RUNTIME === "edge") {
    globalThis.instrumentationFinished = "edge";
  } else if (process.env.NEXT_RUNTIME === "nodejs") {
    globalThis.instrumentationFinished = "nodejs";
  } else {
    await require("this should fail");
  }
}
`,
    );

    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      logLevel: "silent",
    });
    await expect(builder.buildApp()).resolves.not.toThrow();
  }, 120_000);
});
