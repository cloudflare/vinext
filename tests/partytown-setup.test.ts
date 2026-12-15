/**
 * Ported from Next.js: test/e2e/script-loader/partytown-missing.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/script-loader/partytown-missing.test.ts
 *
 * With `experimental.nextScriptWorkers`, `next build` and `next dev` fail when
 * `@builder.io/partytown` isn't installed (lib/verify-partytown-setup.ts).
 * `next start` doesn't check.
 */
import path from "node:path";
import { resolveConfig } from "vite";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { nextPackageManager } from "../packages/vinext/src/build/verify-partytown-setup.js";
import { buildPagesFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/pages-partytown-missing");
const PARTYTOWN_ERROR_RE =
  /It looks like you're trying to use Partytown with next\/script but do not have the required package\(s\) installed.Please install Partytown by running:.*?(npm|pnpm|yarn) (install|add) (--save-dev|--dev) @builder\.io\/partytownIf you are not trying to use Partytown, please disable the experimental "nextScriptWorkers" flag in next\.config\.js\./;

function resolveFixtureConfig(command: "build" | "serve", isPreview: boolean) {
  return resolveConfig(
    { root: FIXTURE_DIR, configFile: false, plugins: [vinext()], logLevel: "silent" },
    command,
    "production",
    "production",
    isPreview,
  );
}

describe("Partytown setup", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("fails the build when nextScriptWorkers is on and Partytown is missing", async () => {
    vi.stubEnv("npm_config_user_agent", "pnpm/10.33.0 npm/? node/v24.15.0 darwin arm64");
    let error: unknown;
    try {
      await buildPagesFixture(FIXTURE_DIR);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message.replace(/[\n\r]/g, "")).toMatch(PARTYTOWN_ERROR_RE);
    expect(message).toContain("\tpnpm install --save-dev @builder.io/partytown\n");
  }, 60_000);

  it("checks the dev server but not vite preview, like next dev and next start", async () => {
    vi.stubEnv("npm_config_user_agent", "npm/10.9.0 node/v24.15.0 darwin arm64");
    await expect(resolveFixtureConfig("serve", false)).rejects.toThrow(
      "It looks like you're trying to use Partytown",
    );
    await expect(resolveFixtureConfig("serve", true)).resolves.toBeTruthy();
  }, 60_000);

  it.each([
    ["yarn/1.22.22 npm/? node/v24.15.0", "yarn"],
    ["pnpm/10.33.0 npm/? node/v24.15.0", "pnpm"],
    ["npm/10.9.0 node/v24.15.0", "npm"],
  ])("picks the package manager from the user agent %s", (userAgent, expected) => {
    vi.stubEnv("npm_config_user_agent", userAgent);
    expect(nextPackageManager(FIXTURE_DIR)).toBe(expected);
  });
});
