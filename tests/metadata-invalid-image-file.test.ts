/**
 * Ported from Next.js: test/e2e/app-dir/metadata-invalid-image-file/metadata-invalid-image-file.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-invalid-image-file/metadata-invalid-image-file.test.ts
 *
 * The fixture's app/favicon.ico is the 23 bytes `malformed image content`.
 * With Turbopack, `next build` fails with an ImageProcessingIssue naming the
 * file, titled "Processing image failed", described "unable to decode image
 * data" (turbopack/crates/turbopack-image/src/process/mod.rs).
 */
import path from "node:path";
import { createBuilder } from "vite";
import { describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-metadata-invalid-image-file");

describe("metadata-invalid-image-file", () => {
  it("should error on invalid metadata image file", async () => {
    const root = await createIsolatedFixture(FIXTURE_DIR, "vinext-metadata-invalid-image-");
    try {
      const builder = await createBuilder({
        root,
        configFile: false,
        plugins: [vinext({ appDir: root, nextConfig: {} })],
        logLevel: "silent",
      });
      let message = "";
      try {
        await builder.buildApp();
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      // The file is named relative to the project root, which the plugin
      // passes down to the metadata route entries.
      expect(message).toContain(
        "./app/favicon.ico\nProcessing image failed\nunable to decode image data",
      );
    } finally {
      await removeIsolatedFixture(root);
    }
  }, 120_000);
});
