/**
 * Ported from Next.js: test/e2e/app-dir/metadata-warnings/metadata-warnings-with-metadatabase.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/metadata-warnings/metadata-warnings-with-metadatabase.test.ts
 *
 * Next.js warns, without failing, about viewport fields in `metadata` and
 * deprecated `other` fields while it merges a route's metadata
 * (lib/metadata/metadata-resolution-primitives.ts).
 */
import path from "node:path";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { addAppMetadataWarnings } from "../packages/vinext/src/server/app-metadata-warnings.js";
import { startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-metadata-warnings");

describe("App Router metadata warnings", () => {
  let server: ViteDevServer;
  let baseUrl: string;
  const warn = vi.spyOn(console, "warn");

  beforeAll(async () => {
    warn.mockImplementation(() => {});
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appRouter: true }));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    warn.mockRestore();
  });

  beforeEach(() => {
    warn.mockClear();
  });

  async function warningsFor(pathname: string): Promise<string> {
    const response = await fetch(`${baseUrl}${pathname}`);
    expect(response.status).toBe(200);
    await response.text();
    return warn.mock.calls.map((call) => String(call[0])).join("\n");
  }

  it("warns for unsupported metadata properties", async () => {
    const output = await warningsFor("/unsupported-metadata");
    expect(output).toContain(
      "Unsupported metadata themeColor is configured in metadata export in /unsupported-metadata. Please move it to viewport export instead.\nRead more: https://nextjs.org/docs/app/api-reference/functions/generate-viewport",
    );
  });

  it("warns for deprecated fields in other", async () => {
    const output = await warningsFor("/deprecated-other-fields");
    expect(output).toContain(
      "Use appleWebApp instead\nRead more: https://nextjs.org/docs/app/api-reference/functions/generate-metadata",
    );
    expect(output).toContain(
      "Use icons.apple instead\nRead more: https://nextjs.org/docs/app/api-reference/functions/generate-metadata",
    );
  });

  it("doesn't warn when generateMetadata spreads its parent", async () => {
    const output = await warningsFor("/merge");
    expect(output).not.toContain("Unsupported metadata");
  });

  it("doesn't warn for a viewport export", async () => {
    const output = await warningsFor("/viewport-export");
    expect(output).not.toContain("Unsupported metadata");
  });
});

describe("addAppMetadataWarnings", () => {
  it("names the route in Next's format and logs each warning once", () => {
    const warnings = new Set<string>();
    addAppMetadataWarnings(warnings, { colorScheme: "dark" } as never, "/blog/:slug");
    addAppMetadataWarnings(warnings, { colorScheme: "dark" } as never, "/blog/:slug");
    expect([...warnings]).toEqual([
      "Unsupported metadata colorScheme is configured in metadata export in /blog/[slug]. Please move it to viewport export instead.\nRead more: https://nextjs.org/docs/app/api-reference/functions/generate-viewport",
    ]);
  });

  it("ignores null viewport fields and warns for top-level apple-touch keys", () => {
    const warnings = new Set<string>();
    addAppMetadataWarnings(
      warnings,
      { themeColor: null, viewport: undefined, "apple-touch-fullscreen": "yes" } as never,
      "/",
    );
    expect([...warnings]).toEqual([
      "Use appleWebApp instead\nRead more: https://nextjs.org/docs/app/api-reference/functions/generate-metadata",
    ]);
  });
});
