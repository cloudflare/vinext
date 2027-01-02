/**
 * Tests for scripts/patch-nextjs-vercel-only-failures.mjs.
 *
 * Next.js inverts some e2e tests in deploy mode because of Vercel platform
 * limits. The vinext deploy suite runs in deploy mode, so without the patch
 * Jest reports these tests as failures when vinext passes them. The fixtures
 * are the two suites as of Next.js v16.4.6, copied into a temporary checkout
 * at their real paths.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

const REPO_DIR = path.resolve(import.meta.dirname, "..");
const SCRIPT = path.join(REPO_DIR, "scripts/patch-nextjs-vercel-only-failures.mjs");
const FIXTURE_DIR = path.join(REPO_DIR, "tests/fixtures/nextjs-deploy-vercel-only-failures");

const EXPIRE_TIME = "test/e2e/app-dir/expire-time/expire-time.test.ts";
const PRERENDER_ENCODING = "test/e2e/app-dir/prerender-encoding/prerender-encoding.test.ts";

function fixtureSource(suite: string) {
  return fs.readFileSync(path.join(FIXTURE_DIR, `${path.basename(suite)}.txt`), "utf8");
}

describe("patch-nextjs-vercel-only-failures", () => {
  let nextjsDir: string;

  beforeEach(() => {
    nextjsDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-vercel-only-failures-"));
    for (const suite of [EXPIRE_TIME, PRERENDER_ENCODING]) {
      fs.mkdirSync(path.dirname(path.join(nextjsDir, suite)), { recursive: true });
      fs.writeFileSync(path.join(nextjsDir, suite), fixtureSource(suite));
    }
  });

  afterEach(() => {
    fs.rmSync(nextjsDir, { recursive: true, force: true });
  });

  function patch(dir = nextjsDir) {
    execFileSync(process.execPath, [SCRIPT, dir], { cwd: dir, stdio: "pipe" });
  }

  function read(suite: string) {
    return fs.readFileSync(path.join(nextjsDir, suite), "utf8");
  }

  it("runs the expire-time blocking revalidation test as an ordinary test", () => {
    patch();

    const source = read(EXPIRE_TIME);
    expect(source).not.toContain("isNextDeploy ? it.failing : it");
    expect(source).toContain("const itFailsWhenDeployed = it\n");
    expect(source).toContain(
      "itFailsWhenDeployed(\n    'should do a blocking revalidation when the cache entry has expired'",
    );
  });

  it("removes only the deploy gate on the exact closed catch-all encoded slash test", () => {
    const original = fixtureSource(PRERENDER_ENCODING);
    const testLine = "  it('should preserve an encoded slash in an exact closed catch-all path'";
    expect(original).toContain(`  // @gate !deploy\n${testLine}`);

    patch();

    const source = read(PRERENDER_ENCODING);
    expect(source).not.toMatch(/\/\/ @gate !deploy\n/);
    expect(source).toContain(`still-encoded slash.\n${testLine}`);
    // The adapter-only gate on the open catch-all test is a different reason
    // and stays as upstream.
    expect(source).toContain(
      "  // @gate !deploy || !adapter\n  it('should preserve an encoded slash in an open catch-all fallback'",
    );
    expect(source).toBe(original.replace("  // @gate !deploy\n", ""));
  });

  it("is safe to run more than once", () => {
    patch();
    const once = [read(EXPIRE_TIME), read(PRERENDER_ENCODING)];
    patch();
    expect([read(EXPIRE_TIME), read(PRERENDER_ENCODING)]).toEqual(once);
  });

  it("leaves a checkout without these suites alone", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-vercel-only-failures-empty-"));
    try {
      expect(() => patch(empty)).not.toThrow();
      expect(fs.readdirSync(empty)).toEqual([]);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
});
