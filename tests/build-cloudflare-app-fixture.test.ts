/**
 * `buildCloudflareAppFixture` copies its fixture into the OS temp dir before it
 * builds, and hands the copy's root to the caller only when the build succeeds.
 * When the build fails, it must remove the copy itself, or each failed run
 * leaves a full app copy behind.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { buildCloudflareAppFixture, removeIsolatedFixtureSync } from "./helpers.js";

// A fixture without `@cloudflare/vite-plugin` in its node_modules, so loading
// the plugin from the isolated copy fails.
const FIXTURE_WITHOUT_CF_PLUGIN = path.resolve(
  import.meta.dirname,
  "fixtures/app-type-only-imports",
);

const TMP_ENV_KEYS = ["TMPDIR", "TMP", "TEMP"] as const;

describe("buildCloudflareAppFixture", () => {
  let tmpDir: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    // Point os.tmpdir() at a fresh directory, so copies made by other test
    // files running at the same time can't show up here.
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-cf-build-cleanup-"));
    savedEnv = Object.fromEntries(TMP_ENV_KEYS.map((key) => [key, process.env[key]]));
    for (const key of TMP_ENV_KEYS) process.env[key] = tmpDir;
  });

  afterEach(() => {
    for (const key of TMP_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    removeIsolatedFixtureSync(tmpDir);
  });

  it("removes its isolated fixture copy when the build fails", async () => {
    expect(os.tmpdir()).toBe(tmpDir);
    await expect(buildCloudflareAppFixture(FIXTURE_WITHOUT_CF_PLUGIN)).rejects.toThrow();
    expect(fs.readdirSync(tmpDir).filter((name) => name.startsWith("vinext-cf-build-"))).toEqual(
      [],
    );
  });
});
