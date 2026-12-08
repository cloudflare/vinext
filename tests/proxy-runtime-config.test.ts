/**
 * Ported from Next.js: test/e2e/app-dir/proxy-runtime/proxy-runtime.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/proxy-runtime/proxy-runtime.test.ts
 *
 * `next build` rejects a `runtime` segment config in a proxy file with both
 * bundlers (getPagesPageStaticInfo in build/analysis/get-page-static-info.ts).
 * For `config = { runtime: "edge" }`, Turbopack fails earlier with its own
 * segment-config issue (crates/next-core/src/segment_config.rs). `next dev`
 * only logs the error.
 */
import path from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import { validateMiddlewareModuleExports } from "../packages/vinext/src/plugins/middleware-export-validation.js";
import { buildAppFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-proxy-runtime-config");

const NODE_RUNTIME_MESSAGE =
  'Route segment config is not allowed in Proxy file at "./proxy.ts". Proxy always runs on Node.js runtime. Learn more: https://nextjs.org/docs/messages/middleware-to-proxy';

function validateBuild(source: string, filePath = "/app/proxy.ts", isProxy = true): void {
  validateMiddlewareModuleExports(source, filePath, filePath, isProxy, true);
}

describe("proxy runtime segment config", () => {
  it("fails the build with Turbopack's issue for config.runtime 'edge'", async () => {
    // Printed unindented, as `next build` prints it, because Vite's CLI
    // indents every line of an error a plugin throws and the deploy suite
    // matches the message line by line (build/build-error-report.ts).
    const printed: string[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
    try {
      await expect(buildAppFixture(FIXTURE_DIR)).rejects.toThrow("reported above");
    } finally {
      errorSpy.mockRestore();
    }
    expect(printed.join("\n")).toContain(
      "> Build error occurred\nError: ./proxy.ts:3:14\n" +
        "Error: Next.js can't recognize the exported `config` field in route. Proxy does not support Edge runtime.\n" +
        "The exported configuration object in a source file needs to have a very specific format from which some properties can be statically parsed at compiled-time.\n" +
        "https://nextjs.org/docs/app/api-reference/file-conventions/route-segment-config",
    );
  }, 120_000);

  it.each([
    [
      "export const runtime 'nodejs'",
      'export default function () {}\nexport const runtime = "nodejs";',
    ],
    [
      "export const runtime 'edge'",
      "export default function () {}\nexport const runtime = `edge`;",
    ],
    [
      "config.runtime 'nodejs'",
      'export default function () {}\nexport const config = { "runtime": "nodejs", matcher: "/" };',
    ],
  ])("rejects %s in builds with the shared message", (_name, source) => {
    expect(() => validateBuild(source)).toThrow(NODE_RUNTIME_MESSAGE);
  });

  it("names a proxy under src/", () => {
    expect(() =>
      validateBuild(
        'export default function () {}\nexport const runtime = "nodejs";',
        "/app/src/proxy.ts",
      ),
    ).toThrow('Route segment config is not allowed in Proxy file at "./src/proxy.ts".');
  });

  it.each([
    [
      "a matcher-only config",
      'export default function () {}\nexport const config = { matcher: "/" };',
    ],
    [
      "an undefined runtime",
      "export default function () {}\nexport const config = { runtime: undefined };",
    ],
    [
      "a non-static runtime",
      'const r = "edge";\nexport default function () {}\nexport const runtime = r;',
    ],
    ["a non-const export", 'export default function () {}\nexport let runtime = "edge";'],
    // extractExportedConstValue keeps the last value of a repeated key.
    [
      "a runtime overridden by a later undefined",
      'export default function () {}\nexport const config = { runtime: "nodejs", runtime: undefined };',
    ],
    [
      "an edge runtime overridden by a later undefined",
      'export default function () {}\nexport const config = { runtime: "edge", runtime: undefined };',
    ],
  ])("accepts %s", (_name, source) => {
    expect(() => validateBuild(source)).not.toThrow();
  });

  it("rejects a runtime set by a later repeated key", () => {
    expect(() =>
      validateBuild(
        'export default function () {}\nexport const config = { runtime: undefined, runtime: "nodejs" };',
      ),
    ).toThrow(NODE_RUNTIME_MESSAGE);
  });

  // NextRuntime::Edge has `#[serde(alias = "experimental-edge")]`, and
  // Turbopack rejects any config.runtime entry that parses to it.
  it.each([
    ["experimental-edge", '{ runtime: "experimental-edge" }'],
    ["edge before a later runtime", '{ runtime: "edge", runtime: "nodejs" }'],
  ])("reports Turbopack's issue for config.runtime %s", (_name, config) => {
    expect(() =>
      validateBuild(`export default function () {}\nexport const config = ${config};`),
    ).toThrow(
      "./proxy.ts:2:14\nError: Next.js can't recognize the exported `config` field in route. Proxy does not support Edge runtime.\n",
    );
  });

  it("accepts a runtime config in middleware.ts and in dev", () => {
    const source = 'export default function () {}\nexport const config = { runtime: "edge" };';
    expect(() => validateBuild(source, "/app/middleware.ts", false)).not.toThrow();
    expect(() =>
      validateMiddlewareModuleExports(source, "/app/proxy.ts", "/app/proxy.ts", true, false),
    ).not.toThrow();
  });
});
