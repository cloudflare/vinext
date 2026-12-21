/**
 * With `cacheComponents: true`, a failed `next build` names each route handler
 * that exports an incompatible route segment config by its `./`-prefixed,
 * project-relative path, next to the message.
 *
 * Ported from Next.js: test/e2e/app-dir/cache-components-route-handler-errors/cache-components-route-handler-errors.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/cache-components-route-handler-errors/cache-components-route-handler-errors.test.ts
 */
import path from "node:path";
import { posix, win32 } from "pathslash";
import { createBuilder } from "vite";
import { describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { segmentConfigErrorModulePath } from "../packages/vinext/src/plugins/cache-components-segment-config.js";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-cache-components-route-handler-errors",
);

function incompatibleMessage(name: string): string {
  return (
    `"${name}" is not compatible with \`nextConfig.cacheComponents\`. Please remove it. ` +
    "Read more: https://nextjs.org/docs/app/guides/migrating-to-cache-components"
  );
}

/** What the CLI prints for a failed build: Vite's header with the module id, then the message. */
function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const parts: string[] = [];
  const visit = (e: unknown): void => {
    if (!(e instanceof Error)) return void parts.push(String(e));
    const { id, plugin, errors } = e as Error & {
      id?: string;
      plugin?: string;
      errors?: unknown[];
    };
    parts.push(`[plugin ${plugin ?? ""}] ${id ?? ""}`, e.message);
    for (const inner of errors ?? []) visit(inner);
  };
  visit(error);
  return parts.join("\n");
}

describe("cache-components-route-handler-errors", () => {
  it("names each route handler by its ./app-relative path when the build fails", async () => {
    const root = await createIsolatedFixture(FIXTURE_DIR, "vinext-cc-route-errors-");
    try {
      let error: unknown;
      const builder = await createBuilder({
        root,
        configFile: false,
        plugins: [vinext({ appDir: root })],
        logLevel: "silent",
      });
      try {
        await builder.buildApp();
      } catch (e) {
        error = e;
      }
      expect(error, "the build should fail").toBeDefined();
      const text = errorText(error);
      // Next.js names each module by its project-relative path, next to its
      // messages: both of route-with-dynamic's exports are reported at once.
      expect(text).toContain(
        "./app/route-with-dynamic/route.ts\n" +
          `Route segment config ${incompatibleMessage("dynamic")}\n` +
          `Route segment config ${incompatibleMessage("runtime")}`,
      );
      expect(text).toContain(
        "./app/route-with-revalidate/route.ts\n" +
          `Route segment config ${incompatibleMessage("revalidate")}`,
      );
      expect(text).toContain(
        "./app/route-with-fetchcache/route.ts\n" +
          `Route segment config ${incompatibleMessage("fetchCache")}`,
      );
    } finally {
      removeIsolatedFixtureSync(root);
    }
  }, 120_000);
});

// vinext's `appDir` option may point outside the Vite root, where Next.js has
// no equivalent. Both platforms' path rules run on every OS, through pathslash.
describe("segmentConfigErrorModulePath", () => {
  it("names a module inside the root by its ./-prefixed relative path", () => {
    expect(segmentConfigErrorModulePath("/proj", "/proj/app/route.ts", posix)).toBe(
      "./app/route.ts",
    );
    expect(segmentConfigErrorModulePath("/proj", "/proj/src/app/page.tsx", posix)).toBe(
      "./src/app/page.tsx",
    );
    expect(segmentConfigErrorModulePath("C:/proj", "C:/proj/app/route.ts", win32)).toBe(
      "./app/route.ts",
    );
  });

  it("names a module outside the root by its absolute path", () => {
    expect(segmentConfigErrorModulePath("/proj", "/routes/app/page.tsx", posix)).toBe(
      "/routes/app/page.tsx",
    );
    expect(segmentConfigErrorModulePath("C:/proj", "C:/routes/app/page.tsx", win32)).toBe(
      "C:/routes/app/page.tsx",
    );
    // A directory whose name only starts with ".." is still inside the root.
    expect(segmentConfigErrorModulePath("/proj", "/proj/..app/page.tsx", posix)).toBe(
      "./..app/page.tsx",
    );
  });

  it("names a module on another Windows drive by its absolute path", () => {
    expect(segmentConfigErrorModulePath("C:/proj", "D:/routes/app/page.tsx", win32)).toBe(
      "D:/routes/app/page.tsx",
    );
  });
});
