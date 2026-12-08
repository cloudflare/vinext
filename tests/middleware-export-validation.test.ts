import { describe, expect, it } from "vite-plus/test";
import {
  hasValidMiddlewareModuleExport,
  validateMiddlewareModuleExports,
} from "../packages/vinext/src/plugins/middleware-export-validation.js";
import { validateAppClientEntryExports } from "../packages/vinext/src/plugins/app-client-entry-exports.js";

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

// Messages and matching rules probed against next@16.2.7 (rejected where both
// `next build --webpack` and `next build --turbopack` fail), with Next.js
// 16.4.6's static info names (unstable_paramMatching). The client-module
// `instant` segment config is app-segment-config-validation.ts's.
describe('App Router "use client" entry export validation', () => {
  const metadataMessage = (name: string) =>
    `You are attempting to export "${name}" from a component marked with "use client", which is disallowed. "${name}" must be resolved on the server before the page component is rendered. Keep your page as a Server Component and move Client Component logic to a separate file. Read more: https://nextjs.org/docs/app/api-reference/functions/generate-metadata#why-generatemetadata-is-server-component-only`;
  const generateStaticParamsMessage =
    'Next.js can\'t recognize the exported `generateStaticParams` field in route. App pages cannot use both "use client" and export function "generateStaticParams()".';
  const validate = (exports: string, id = "/app/page.tsx") =>
    validateAppClientEntryExports(`"use client";\n${exports}`, id);

  it("rejects metadata exports from a client page with Next.js's messages", () => {
    const source = `'use client'
export async function generateMetadata() { return { title: "x" }; }
export const metadata = { title: "y" };
export function generateViewport() { return {}; }
export const viewport = { themeColor: "red" };
export default function Page() { return <p>cm</p>; }
`;
    expect(() => validateAppClientEntryExports(source, "/app/cm/page.js")).toThrow(
      `${metadataMessage("generateMetadata")}\n\n${metadataMessage("metadata")}`,
    );
  });

  it.each([
    ["a declared function", "export function generateStaticParams() { return []; }"],
    ["an async function", "export async function generateStaticParams() { return []; }"],
    ["a declared TypeScript function", "export declare function generateStaticParams(): [];"],
    ["a variable", "export let generateStaticParams = () => [];"],
    [
      "its local name",
      "function generateStaticParams() { return []; }\nexport { generateStaticParams as gsp };",
    ],
    ["a re-export", 'export { generateStaticParams } from "./gsp";'],
    [
      "a type-only export",
      "type generateStaticParams = () => [];\nexport type { generateStaticParams };",
    ],
    [
      "a function before a later specifier",
      "export function generateStaticParams() { return []; }\nconst x = 1;\nexport { x as getStaticProps };",
    ],
    [
      "a specifier after another static info function",
      "function generateStaticParams() { return []; }\nexport function generateSitemaps() { return []; }\nexport { generateStaticParams as gsp };",
    ],
  ])("rejects generateStaticParams exported as %s", (_name, exports) => {
    expect(() => validate(exports)).toThrow(generateStaticParamsMessage);
  });

  it("checks layout and route files", () => {
    for (const id of ["/app/layout.js", "/app/api/route.ts"]) {
      expect(() => validate("export const metadata = {};", id)).toThrow(
        metadataMessage("metadata"),
      );
      expect(() => validate("export function generateStaticParams() { return []; }", id)).toThrow(
        generateStaticParamsMessage,
      );
    }
  });

  it.each([
    ["a local name", "const metadata = {};\nexport { metadata as pageMetadata };", "metadata"],
    ["a re-export", 'export { generateMetadata } from "./meta";', "generateMetadata"],
    ["a later declarator", "export const a = 1, metadata = {};", "metadata"],
  ])("rejects metadata exported under %s", (_name, exports, rejected) => {
    expect(() => validate(exports, "/app/layout.js")).toThrow(metadataMessage(rejected));
  });

  // Webpack builds accept each of these, so a Next.js app may ship them.
  it.each([
    [
      "viewport, segment config and other generator exports",
      `export function generateViewport() { return {}; }
export const viewport = { themeColor: "red" };
export const revalidate = 60;
export const dynamic = "force-static";
export function generateImageMetadata() { return []; }
export function generateSitemaps() { return []; }`,
    ],
    ["metadata exported under a local alias", "const foo = {};\nexport { foo as metadata };"],
    ["metadata from a class", "export class metadata {}"],
    ["destructured metadata", "export const { metadata } = { metadata: {} };"],
    ["a type-only metadata export", "type metadata = {};\nexport type { metadata };"],
    [
      "a type-only metadata specifier",
      "type generateMetadata = {};\nexport { type generateMetadata };",
    ],
    ["a declared metadata variable", "export declare const metadata: {};"],
    [
      "imported metadata types",
      'import type { Metadata as metadata } from "next";\nexport { metadata };',
    ],
    [
      "an imported metadata type",
      'import { type Metadata as metadata } from "next";\nexport { metadata };',
    ],
    [
      "generateStaticParams exported from another name",
      "function gsp() { return []; }\nexport { gsp as generateStaticParams };",
    ],
    ["generateStaticParams from a class", "export class generateStaticParams {}"],
    [
      "generateStaticParams as a later declarator",
      "export const x = 1, generateStaticParams = () => [];",
    ],
    ["a destructured generateStaticParams", "export const [generateStaticParams] = [() => []];"],
    [
      "generateStaticParams followed by another static info function",
      "export function generateStaticParams() { return []; }\nexport const generateSitemaps = () => [];",
    ],
    ["a namespace re-export", 'export * as generateStaticParams from "./gsp";'],
    [
      "generateStaticParams followed by unstable_paramMatching",
      "export function generateStaticParams() { return []; }\nexport function unstable_paramMatching() {}",
    ],
  ])("allows %s", (_name, exports) => {
    expect(() => validate(exports)).not.toThrow();
  });

  it("runs only the requested checks", () => {
    const metadata = '"use client";\nexport const metadata = {};';
    const generateStaticParams = '"use client";\nexport function generateStaticParams() {}';
    const staticInfoOnly = { metadata: false, staticInfo: true };
    const metadataOnly = { metadata: true, staticInfo: false };
    expect(() =>
      validateAppClientEntryExports(metadata, "/shared/c.js", metadata, staticInfoOnly),
    ).not.toThrow();
    expect(() =>
      validateAppClientEntryExports(metadata, "/shared/page.js", metadata, metadataOnly),
    ).toThrow('You are attempting to export "metadata"');
    expect(() =>
      validateAppClientEntryExports(
        generateStaticParams,
        "/shared/page.js",
        generateStaticParams,
        metadataOnly,
      ),
    ).not.toThrow();
    expect(() =>
      validateAppClientEntryExports(
        generateStaticParams,
        "/shared/c.js",
        generateStaticParams,
        staticInfoOnly,
      ),
    ).toThrow("generateStaticParams");
  });

  it.each([
    [
      "a server page",
      "export const metadata = {}; export function generateStaticParams() { return []; }",
    ],
    [
      'a "use client" string after the directive prologue',
      'import "./x"; "use client"; export const metadata = {};',
    ],
  ])("allows exports from %s", (_name, source) => {
    expect(() => validateAppClientEntryExports(source, "/app/page.js")).not.toThrow();
  });
});
