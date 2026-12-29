/**
 * Ported from Next.js: test/e2e/app-dir/metadata-invalid-image-file/metadata-invalid-image-file.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-invalid-image-file/metadata-invalid-image-file.test.ts
 *
 * The fixture's app/favicon.ico is the 23 bytes `malformed image content`.
 * With Turbopack, `next build` fails with an ImageProcessingIssue naming the
 * file, titled "Processing image failed", described "unable to decode image
 * data" (turbopack/crates/turbopack-image/src/process/mod.rs), and the CLI
 * frames the failure with "Build error occurred"
 * (packages/next/src/cli/next-build.ts).
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vite-plus/test";
import { createIsolatedFixture, removeIsolatedFixture } from "./helpers.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(import.meta.dirname, "../packages/vinext/dist/cli.js");
const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-metadata-invalid-image-file");
const NODE_MODULES_DIR = path.resolve(import.meta.dirname, "fixtures/app-basic/node_modules");

describe("metadata-invalid-image-file", () => {
  it("should error on invalid metadata image file", async () => {
    const root = await createIsolatedFixture(
      FIXTURE_DIR,
      "vinext-metadata-invalid-image-",
      undefined,
      NODE_MODULES_DIR,
    );
    try {
      let cliOutput = "";
      let exitCode: unknown = 0;
      try {
        await execFileAsync(process.execPath, [CLI_PATH, "build"], {
          cwd: root,
          env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
          timeout: 90_000,
          maxBuffer: 4 * 1024 * 1024,
        });
      } catch (error) {
        const failure = error as { code?: unknown; stdout?: string; stderr?: string };
        exitCode = failure.code;
        cliOutput = `${failure.stdout ?? ""}${failure.stderr ?? ""}`;
      }

      // `next build` should fail
      expect(exitCode).toBe(1);
      expect(cliOutput).toContain("app/favicon.ico");
      expect(cliOutput).toContain("Processing image failed");
      expect(cliOutput).toContain("unable to decode image data");
      expect(cliOutput).toContain("Build error occurred");
      // The file is named relative to the project root, which the plugin
      // passes down to the metadata route entries, as Turbopack names it.
      expect(cliOutput).toContain("Error: ./app/favicon.ico\n");
    } finally {
      await removeIsolatedFixture(root);
    }
  }, 120_000);
});
