/**
 * Where `vinext:server-asset-urls` puts the asset imports it adds: after the
 * hashbang and the directive prologue (`"use client"`, `"use server"`), which
 * must stay at the top of the module, and ahead of the module's own code.
 *
 * Nothing at runtime shows a misplaced directive in the fixture route
 * (tests/pages-edge-blob-assets.test.ts covers the runtime behaviour), so this
 * checks the transform's output directly.
 */
import path from "node:path";
import type { Plugin } from "vite";
import { parseAst } from "vite";
import { describe, expect, it } from "vite-plus/test";
import { createServerAssetUrlsPlugin } from "../packages/vinext/src/plugins/server-asset-urls.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/pages-edge-blob-assets");
const MODULE_ID = path.join(FIXTURE_DIR, "pages/api/edge.js");
const ASSET_EXPRESSION = 'new URL("../../src/text-file.txt", import.meta.url)';
const ASSET_IMPORT_RE =
  /^import __vinext_server_asset_0 from ".*\/src\/text-file\.txt\?vinext-server-asset";$/;

function unwrapHook(hook: unknown): Function {
  return typeof hook === "function" ? hook : (hook as { handler: Function }).handler;
}

async function transform(code: string): Promise<string> {
  const plugin: Plugin = createServerAssetUrlsPlugin({ fetchCacheModule: "/fetch-cache.js" });
  unwrapHook(plugin.configResolved).call({}, { root: FIXTURE_DIR });
  const result = await unwrapHook(plugin.transform).call(
    { resolve: async () => null, environment: undefined },
    code,
    MODULE_ID,
  );
  expect(result).not.toBeNull();
  // The output must still be a valid module.
  parseAst(result.code);
  return result.code;
}

describe("vinext:server-asset-urls import placement", () => {
  it("puts the imports first in a module without a prologue", async () => {
    const lines = (await transform(`export const url = ${ASSET_EXPRESSION};\n`)).split("\n");
    expect(lines[0]).toMatch(ASSET_IMPORT_RE);
    expect(lines[1]).toBe("export const url = new URL(__vinext_server_asset_0);");
  });

  it('keeps a "use client" directive first', async () => {
    const lines = (
      await transform(`"use client";\nexport const url = ${ASSET_EXPRESSION};\n`)
    ).split("\n");
    expect(lines[0]).toBe('"use client";');
    expect(lines[1]).toMatch(ASSET_IMPORT_RE);
  });

  it("keeps the hashbang and every directive of the prologue ahead of the imports", async () => {
    const lines = (
      await transform(
        `#!/usr/bin/env node\n'use strict';\n"use server";\nexport async function action() {\n  return ${ASSET_EXPRESSION};\n}\n`,
      )
    ).split("\n");
    expect(lines.slice(0, 3)).toEqual(["#!/usr/bin/env node", "'use strict';", '"use server";']);
    expect(lines[3]).toMatch(ASSET_IMPORT_RE);
  });

  it("does not treat a string expression after other code as a directive", async () => {
    const lines = (
      await transform(`export const url = ${ASSET_EXPRESSION};\n"use client";\n`)
    ).split("\n");
    expect(lines[0]).toMatch(ASSET_IMPORT_RE);
  });
});
