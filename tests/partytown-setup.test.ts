/**
 * Ported from Next.js: test/e2e/script-loader/partytown-missing.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/script-loader/partytown-missing.test.ts
 *
 * With `experimental.nextScriptWorkers`, `next build` and `next dev` fail when
 * `@builder.io/partytown` isn't installed (lib/verify-partytown-setup.ts).
 */
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { buildPagesFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/pages-partytown-missing");

describe("Partytown setup", () => {
  it("fails the build when nextScriptWorkers is on and Partytown is missing", async () => {
    let error: unknown;
    try {
      await buildPagesFixture(FIXTURE_DIR);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message.replace(/[\n\r]/g, "")).toMatch(
      /It looks like you're trying to use Partytown with next\/script but do not have the required package\(s\) installed.Please install Partytown by running:.*?(npm|pnpm|yarn) (install|add) (--save-dev|--dev) @builder\.io\/partytownIf you are not trying to use Partytown, please disable the experimental "nextScriptWorkers" flag in next\.config\.js\./,
    );
  }, 60_000);
});
