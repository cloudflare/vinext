import { afterEach, describe, expect, it } from "vite-plus/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_DIR = path.resolve(import.meta.dirname, "..");
const FIXTURES = path.join(REPO_DIR, "tests/fixtures/nextjs-deploy-harness");
const NOT_FOUND_TEST = "test/e2e/app-dir/not-found-non-document/not-found-non-document.test.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-deploy-harness-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function runScript(script: string, args: string[]): string {
  return execFileSync(process.execPath, [path.join(REPO_DIR, "scripts", script), ...args], {
    encoding: "utf8",
  });
}

function buildManifest(nextjsDir: string): { suites: Record<string, { failed?: string[] }> } {
  const output = path.join(makeTempDir(), "manifest.json");
  runScript("nextjs-deploy-manifest.mjs", [nextjsDir, output, "--filter", "app"]);
  const manifest: unknown = JSON.parse(fs.readFileSync(output, "utf8"));
  if (!manifest || typeof manifest !== "object" || !("suites" in manifest)) {
    throw new Error("manifest has no suites");
  }
  return manifest as { suites: Record<string, { failed?: string[] }> };
}

describe("nextjs-deploy-manifest version overrides", () => {
  it("skips the tests v16.2.6 asserts differently from canary, keeping upstream's own", () => {
    const { suites } = buildManifest(path.join(FIXTURES, "next-16.2.6"));

    expect(suites["test/e2e/app-dir/actions/app-action.test.ts"]?.failed).toEqual([
      "app-dir action handling upstream known failure",
      "app-dir action handling Edge SSR should handle calls to redirect() with a relative URL in a single pass",
      "app-dir action handling Edge SSR should handle calls to redirect() with a absolute URL in a single pass",
      "app-dir action handling fetch actions should handle calls to redirect() with a relative URL in a single pass",
      "app-dir action handling fetch actions should handle calls to redirect() with a absolute URL in a single pass",
    ]);
    expect(
      suites["test/e2e/app-dir/actions-unrecognized/actions-unrecognized.test.ts"]?.failed,
    ).toContain(
      "unrecognized server actions should error and log a warning when submitting a server action with an unrecognized ID - edge server action invoked from JS - with complex argument",
    );
    expect(suites["test/e2e/app-dir/navigation-focus/navigation-focus.test.ts"]?.failed).toEqual([
      "navigation-focus navigation to an interactive segment",
      "navigation-focus navigation to a scrollable segment",
    ]);
    const skipped = Object.values(suites).flatMap((suite) => suite.failed ?? []);
    // 18 drifted tests plus the fixture's own upstream entry.
    expect(skipped).toHaveLength(19);
  });

  it("skips nothing extra on a version without overrides", () => {
    const { suites } = buildManifest(path.join(FIXTURES, "next-16.4.6"));

    expect(suites).toEqual({
      "test/e2e/app-dir/actions/app-action.test.ts": {
        failed: ["app-dir action handling upstream known failure"],
      },
    });
  });
});

describe("patch-nextjs-vercel-cdn-expectations", () => {
  function checkoutWithNotFoundTest(): string {
    const nextjsDir = makeTempDir();
    const target = path.join(nextjsDir, NOT_FOUND_TEST);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(FIXTURES, "not-found-non-document.test.ts.txt"), target);
    return nextjsDir;
  }

  it("runs the next start assertions of both subresource tests", () => {
    const nextjsDir = checkoutWithNotFoundTest();
    runScript("patch-nextjs-vercel-cdn-expectations.mjs", [nextjsDir]);

    const patched = fs.readFileSync(path.join(nextjsDir, NOT_FOUND_TEST), "utf8");
    expect(patched).not.toContain("if (isNextDeploy) {");
    expect(patched.match(/if \(false \/\* vinext: Vercel CDN only \*\/\) \{/g)).toHaveLength(2);
    // The next start branches are untouched.
    expect(patched.match(/expect\(await res\.text\(\)\)\.toBe\('Not Found'\)/g)).toHaveLength(2);
  });

  it("changes nothing on a second run", () => {
    const nextjsDir = checkoutWithNotFoundTest();
    runScript("patch-nextjs-vercel-cdn-expectations.mjs", [nextjsDir]);
    const once = fs.readFileSync(path.join(nextjsDir, NOT_FOUND_TEST), "utf8");
    runScript("patch-nextjs-vercel-cdn-expectations.mjs", [nextjsDir]);

    expect(fs.readFileSync(path.join(nextjsDir, NOT_FOUND_TEST), "utf8")).toBe(once);
  });

  it("leaves a checkout without the test alone", () => {
    const nextjsDir = makeTempDir();

    expect(runScript("patch-nextjs-vercel-cdn-expectations.mjs", [nextjsDir])).toBe("");
    expect(fs.readdirSync(nextjsDir)).toEqual([]);
  });
});
