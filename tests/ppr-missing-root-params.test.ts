/**
 * Ported from Next.js: test/e2e/app-dir/ppr-missing-root-params/ppr-missing-root-params.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/ppr-missing-root-params/ppr-missing-root-params.test.ts
 *
 * With cacheComponents, `next build` fails when an App page under a dynamic
 * root layout provides no value for a root param through generateStaticParams
 * (validateParams in packages/next/src/build/static-paths/app.ts). Like the
 * Next.js fixtures, each fixture's vite.config.ts has no prerender config;
 * vite.prerender.config.ts builds the same app with prerendering, where path
 * discovery runs the check.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vite-plus/test";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(import.meta.dirname, "../packages/vinext/dist/cli.js");
const NODE_MODULES_DIR = path.resolve(import.meta.dirname, "fixtures/app-basic/node_modules");

async function build(
  fixture: string,
  { configFile, filter }: { configFile?: string; filter?: (src: string) => boolean } = {},
): Promise<{ ok: boolean; output: string }> {
  const root = await createIsolatedFixture(
    path.resolve(import.meta.dirname, "fixtures", fixture),
    `vinext-${fixture}-`,
    filter,
    NODE_MODULES_DIR,
  );
  try {
    const args = configFile ? ["build", "--config", configFile] : ["build"];
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      cwd: root,
      env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
      timeout: 90_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { ok: true, output: stdout + stderr };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string };
    return { ok: false, output: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  } finally {
    removeIsolatedFixtureSync(root);
  }
}

const cases = [
  {
    name: "single",
    message:
      "Error: A required root parameter (lang) was not provided in generateStaticParams for /[lang], please provide at least one value.",
  },
  {
    name: "multiple",
    message:
      "Error: Required root params (lang, region) were not provided in generateStaticParams for /[lang]/[region], please provide at least one value for each.",
  },
  {
    name: "nested",
    message:
      "Error: A required root parameter (lang) was not provided in generateStaticParams for /[lang]/blog/[slug], please provide at least one value.",
  },
  // Next.js checks every App page, including `/[lang]` rendered from the
  // `@panel` slot's page under a layout with no page of its own.
  {
    name: "slot-only",
    message:
      "Error: A required root parameter (lang) was not provided in generateStaticParams for /[lang], please provide at least one value.",
  },
  // Next.js chains a parallel slot's generateStaticParams with the main
  // tree's (build/segment-config/app/app-segments.ts collectAppPageSegments),
  // and checks the combined sets. The `@panel` slot's generator, the route's
  // only one, gives `id` but no `lang`.
  {
    name: "slot-generator",
    message:
      "Error: A required root parameter (lang) was not provided in generateStaticParams for /[lang]/[id], please provide at least one value.",
  },
];

it.each(cases)(
  "ppr-missing-root-params ($name) should result in a build error",
  async ({ name, message }) => {
    const result = await build(`app-ppr-missing-root-params-${name}`);
    expect(result.ok, result.output.slice(-4000)).toBe(false);
    expect(result.output).toContain(message);
  },
  120_000,
);

it.each(cases)(
  "ppr-missing-root-params ($name) should result in a build error with prerendering",
  async ({ name, message }) => {
    const result = await build(`app-ppr-missing-root-params-${name}`, {
      configFile: "vite.prerender.config.ts",
    });
    expect(result.ok, result.output.slice(-4000)).toBe(false);
    expect(result.output).toContain(message);
  },
  120_000,
);

// The root layout gives `locale` a value, which every page under it inherits.
it("builds a cacheComponents app that provides its root params without prerendering", async () => {
  const result = await build("app-ppr-fallback-shell", { configFile: "vite.plain.config.ts" });
  expect(result.ok, result.output.slice(-4000)).toBe(true);
  expect(result.output).not.toContain("root param");
}, 120_000);

// Next.js chains the generateStaticParams of parallel slot segments with the
// main tree's (build/segment-config/app/app-segments.ts collectAppPageSegments),
// so the slot's `lang` values satisfy the root param. `/[lang]/star` gets its
// slot generator through `export * from "./params"`.
it("builds a cacheComponents app whose root param values come from a parallel slot", async () => {
  const result = await build("app-ppr-root-params-parallel-slot");
  expect(result.ok, result.output.slice(-4000)).toBe(true);
  expect(result.output).not.toContain("root param");
}, 120_000);

// A generator that reads a Cloudflare binding, or a Workers global such as
// `caches`, can't run in the local Node build. The app built before; it still
// builds, with a warning that the check was skipped for each such route
// (`vinext-cloudflare deploy --warm-cache` runs it in the Worker).
it("skips the check with a warning when generateStaticParams needs the Workers runtime", async () => {
  const result = await build("app-ppr-root-params-cloudflare-bindings", {
    filter: (src) => !src.includes(`${path.sep}app${path.sep}docs`),
  });
  expect(result.ok, result.output.slice(-4000)).toBe(true);
  expect(result.output).toContain(
    "Warning: skipped the Cache Components root param check for /[lang]:",
  );
  expect(result.output).toContain("Cloudflare bindings are unavailable during build-time");
  expect(result.output).toContain(
    "Warning: skipped the Cache Components root param check for /cached/[region]:",
  );
}, 120_000);

// Only the route whose generator needs the Workers runtime is skipped: the
// check still runs for `/docs/[region]/[slug]`, visited after `/[lang]`, and
// fails it.
it("still checks the other routes when one route's generateStaticParams needs Cloudflare bindings", async () => {
  const result = await build("app-ppr-root-params-cloudflare-bindings");
  expect(result.ok, result.output.slice(-4000)).toBe(false);
  expect(result.output).toContain(
    "Error: A required root parameter (region) was not provided in generateStaticParams for /docs/[region]/[slug], please provide at least one value.",
  );
}, 120_000);

// Only a failure of the app's own generator is skipped. vinext's own checks,
// which Next.js runs in every mode, still fail the plain build. Each case
// builds one of the fixture's root layouts.
const INVALID_RESULT_ROOTS = ["[lang]", "bigint", "esm"];
const onlyRoot =
  (root: string) =>
  (src: string): boolean =>
    !INVALID_RESULT_ROOTS.some(
      (other) => other !== root && src.includes(`${path.sep}app${path.sep}${other}`),
    );

it.each([
  // Malformed output, which Next.js rejects in its own words.
  { root: "[lang]", message: null },
  // A bigint nested in an array, for a non-repeat param: Next.js's check on the
  // param's type (build/static-paths/app.ts validateParams).
  {
    root: "bigint",
    message:
      "A required parameter (region) was not provided as a string received object in generateStaticParams for /bigint/[region]",
  },
  // The root param error, whose route names a Node module error code.
  {
    root: "esm",
    message:
      "Error: A required root parameter (ERR_UNSUPPORTED_ESM_URL_SCHEME) was not provided in generateStaticParams for /esm/[ERR_UNSUPPORTED_ESM_URL_SCHEME], please provide at least one value.",
  },
])(
  "fails a plain build on vinext's own check ($root)",
  async ({ root, message }) => {
    const result = await build("app-ppr-root-params-invalid-result", { filter: onlyRoot(root) });
    expect(result.ok, result.output.slice(-4000)).toBe(false);
    if (message !== null) {
      expect(result.output).toContain(message);
    } else {
      // It fails on the output, before any root param check.
      expect(result.output).not.toContain("root parameter");
    }
    expect(result.output).not.toContain("Warning: skipped the Cache Components root param check");
    // vinext's own error keeps its diagnostic, not the Cloudflare runtime one.
    expect(result.output).not.toContain("Cloudflare runtime bindings cannot execute");
  },
  120_000,
);

// Next.js checks root params only for a route with partial prerendering
// (build/static-paths/app.ts validateParams), so the same app without
// cacheComponents builds. With prerendering, the Cache Components app that
// provides its root params is covered by
// tests/app-ppr-fallback-shell-prerender.test.ts.
it("builds the same app without cacheComponents", async () => {
  const result = await build("app-ppr-missing-root-params-single", {
    filter: (src) => path.basename(src) !== "next.config.js",
  });
  expect(result.ok, result.output.slice(-4000)).toBe(true);
  expect(result.output).not.toContain("root param");
}, 120_000);
