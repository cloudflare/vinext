import { afterEach, describe, expect, it } from "vite-plus/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_DIR = path.resolve(import.meta.dirname, "..");
const FIXTURES = path.join(REPO_DIR, "tests/fixtures/nextjs-deploy-harness");
const VERCEL_ONLY_FIXTURES = path.join(
  REPO_DIR,
  "tests/fixtures/nextjs-deploy-vercel-only-failures",
);
const NOT_FOUND_TEST = "test/e2e/app-dir/not-found-non-document/not-found-non-document.test.ts";
const EXPIRE_TIME_TEST = "test/e2e/app-dir/expire-time/expire-time.test.ts";
const PRERENDER_ENCODING_TEST = "test/e2e/app-dir/prerender-encoding/prerender-encoding.test.ts";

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

describe("run-nextjs-deploy-suite prepare-only mode", () => {
  const SKIP_DEPLOYMENT_FILE = "test/lib/e2e-utils/index.ts";

  // A checkout with one file for each patch script, and a vinext tree whose
  // React predates the error #441 change so the React patch is a no-op.
  function preparedCheckout(): { nextjsDir: string; vinextDir: string } {
    const nextjsDir = makeTempDir();
    fs.writeFileSync(path.join(nextjsDir, "run-tests.js"), "");
    const notFoundTest = path.join(nextjsDir, NOT_FOUND_TEST);
    fs.mkdirSync(path.dirname(notFoundTest), { recursive: true });
    fs.copyFileSync(path.join(FIXTURES, "not-found-non-document.test.ts.txt"), notFoundTest);
    const e2eUtils = path.join(nextjsDir, SKIP_DEPLOYMENT_FILE);
    fs.mkdirSync(path.dirname(e2eUtils), { recursive: true });
    fs.writeFileSync(e2eUtils, "if (options.skipDeployment) {\n}\n");
    for (const suite of [EXPIRE_TIME_TEST, PRERENDER_ENCODING_TEST]) {
      const target = path.join(nextjsDir, suite);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(VERCEL_ONLY_FIXTURES, `${path.basename(suite)}.txt`), target);
    }

    const vinextDir = makeTempDir();
    const react = path.join(vinextDir, "node_modules/react");
    fs.mkdirSync(react, { recursive: true });
    fs.writeFileSync(path.join(react, "package.json"), JSON.stringify({ version: "19.2.0" }));
    return { nextjsDir, vinextDir };
  }

  function prepareOnly(nextjsDir: string, vinextDir: string, env: Record<string, string> = {}) {
    execFileSync("bash", [path.join(REPO_DIR, "scripts/run-nextjs-deploy-suite.sh"), nextjsDir], {
      encoding: "utf8",
      env: {
        ...process.env,
        VINEXT_BUILD: "0",
        NEXTJS_PREPARE: "0",
        NEXTJS_PREPARE_ONLY: "1",
        VINEXT_DIR: vinextDir,
        ...env,
      },
    });
  }

  it("leaves the checkout's tests as upstream wrote them", () => {
    const { nextjsDir, vinextDir } = preparedCheckout();
    const before = {
      notFound: fs.readFileSync(path.join(nextjsDir, NOT_FOUND_TEST), "utf8"),
      e2eUtils: fs.readFileSync(path.join(nextjsDir, SKIP_DEPLOYMENT_FILE), "utf8"),
      expireTime: fs.readFileSync(path.join(nextjsDir, EXPIRE_TIME_TEST), "utf8"),
      prerenderEncoding: fs.readFileSync(path.join(nextjsDir, PRERENDER_ENCODING_TEST), "utf8"),
    };
    prepareOnly(nextjsDir, vinextDir);

    expect(fs.readFileSync(path.join(nextjsDir, NOT_FOUND_TEST), "utf8")).toBe(before.notFound);
    expect(fs.readFileSync(path.join(nextjsDir, SKIP_DEPLOYMENT_FILE), "utf8")).toBe(
      before.e2eUtils,
    );
    expect(fs.readFileSync(path.join(nextjsDir, EXPIRE_TIME_TEST), "utf8")).toBe(before.expireTime);
    expect(fs.readFileSync(path.join(nextjsDir, PRERENDER_ENCODING_TEST), "utf8")).toBe(
      before.prerenderEncoding,
    );
  });

  it("patches the checkout with NEXTJS_PREPARE_PATCH=1", () => {
    const { nextjsDir, vinextDir } = preparedCheckout();
    prepareOnly(nextjsDir, vinextDir, { NEXTJS_PREPARE_PATCH: "1" });

    expect(fs.readFileSync(path.join(nextjsDir, NOT_FOUND_TEST), "utf8")).toContain(
      "if (false /* vinext: Vercel CDN only */) {",
    );
    expect(fs.readFileSync(path.join(nextjsDir, SKIP_DEPLOYMENT_FILE), "utf8")).toContain(
      "process.env.VINEXT_RUN_SKIPPED_DEPLOYMENT_TESTS !== '1'",
    );
    expect(fs.readFileSync(path.join(nextjsDir, EXPIRE_TIME_TEST), "utf8")).not.toContain(
      "isNextDeploy ? it.failing : it",
    );
    const prerenderEncoding = fs.readFileSync(
      path.join(nextjsDir, PRERENDER_ENCODING_TEST),
      "utf8",
    );
    expect(prerenderEncoding).not.toMatch(/\/\/ @gate !deploy\n/);
    expect(prerenderEncoding).toContain("// @gate !deploy || !adapter");
  });
});
