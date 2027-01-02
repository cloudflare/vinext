import { describe, expect, it } from "vite-plus/test";
import {
  hasValidMiddlewareModuleExport,
  validateMiddlewareModuleExports,
} from "../packages/vinext/src/plugins/middleware-export-validation.js";

describe("middleware/proxy static export validation", () => {
  it.each([
    ["default function", "export default function handler() {}"],
    ["default arrow", "export default () => {}"],
    ["named function", "export function proxy() {}"],
    ["named variable", "export const proxy = () => {}"],
    ["named specifier", "const proxy = () => {}; export { proxy }"],
    ["aliased to proxy", "const handler = () => {}; export { handler as proxy }"],
    ["re-exported proxy", 'export { proxy } from "./handler"'],
    ["non-function named value", "export const proxy = 1"],
    ["non-function default value", "export default {}"],
    ["type-only export", "type proxy = () => void; export type { proxy }"],
  ])("accepts proxy %s", (_name, source) => {
    expect(hasValidMiddlewareModuleExport(source, "/app/proxy.ts", true)).toBe(true);
  });

  it.each([
    ["wrong named function", "export function middleware() {}"],
    ["wrong alias", "const proxy = () => {}; export { proxy as handler }"],
    ["no exports", "const proxy = () => {}"],
  ])("rejects proxy %s", (_name, source) => {
    expect(hasValidMiddlewareModuleExport(source, "/app/proxy.ts", true)).toBe(false);
  });

  it("uses the middleware named export for middleware files", () => {
    expect(
      hasValidMiddlewareModuleExport(
        "export function middleware() {}",
        "/app/middleware.ts",
        false,
      ),
    ).toBe(true);
    expect(
      hasValidMiddlewareModuleExport("export function proxy() {}", "/app/middleware.ts", false),
    ).toBe(false);
  });

  it("leaves a module it can't parse unchecked, as Next's parseModule does", () => {
    // getPageStaticInfo gets no AST back from a failed parse and skips the
    // check; a Flow-typed middleware reaches it before the project's Babel config.
    expect(
      hasValidMiddlewareModuleExport(
        "export function middleware(request: {| url: string |}) {}",
        "/app/middleware.js",
        false,
      ),
    ).toBe(true);
  });

  it("throws the canonical Next.js diagnostic", () => {
    expect(() =>
      validateMiddlewareModuleExports(
        "export function middleware() {}",
        "/app/proxy.ts",
        "/app/proxy.ts",
        true,
      ),
    ).toThrow(
      'The file "./proxy.ts" must export a function, either as a default export or as a named "proxy" export.',
    );
  });

  // Ported from Next.js: test/e2e/app-dir/proxy-missing-export/proxy-missing-export.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/proxy-missing-export/proxy-missing-export.test.ts
  // `next build` with Turbopack reports MiddlewareMissingExportIssue
  // (crates/next-core/src/middleware.rs): the file, then "Error: <title>",
  // then the description.
  it("throws the Turbopack build diagnostic during builds", () => {
    let error: unknown;
    try {
      validateMiddlewareModuleExports(
        "export function middleware() {}",
        "/app/proxy.ts",
        "/app/proxy.ts",
        true,
        true,
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "./proxy.ts\n" +
        "Error: Proxy is missing expected function export name\n" +
        "This function is what Next.js runs for every request handled by this proxy (previously called middleware).\n\n" +
        "Why this happens:\n" +
        "- You are migrating from `middleware` to `proxy`, but haven't updated the exported function.\n" +
        "- The file exists but doesn't export a function.\n" +
        "- The export is not a function (e.g., an object or constant).\n" +
        "- There's a syntax error preventing the export from being recognized.\n\n" +
        "To fix it:\n" +
        '- Ensure this file has either a default or "proxy" function export.\n\n' +
        "Learn more: https://nextjs.org/docs/messages/middleware-to-proxy",
    );
  });

  it("names middleware files in the build diagnostic", () => {
    expect(() =>
      validateMiddlewareModuleExports(
        "export function proxy() {}",
        "/app/src/middleware.ts",
        "/app/src/middleware.ts",
        false,
        true,
      ),
    ).toThrow("./src/middleware.ts\nError: Middleware is missing expected function export name\n");
  });

  it("analyzes original CommonJS source before interop transforms", () => {
    expect(hasValidMiddlewareModuleExport("module.exports = () => {}", "/app/proxy.js", true)).toBe(
      false,
    );
  });
});
