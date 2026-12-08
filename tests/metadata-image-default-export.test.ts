import { describe, expect, it } from "vite-plus/test";
import {
  createMetadataImageDefaultExportPlugin,
  readModuleHasDefaultExport,
} from "../packages/vinext/src/plugins/metadata-image-default-export.js";

// Ported from Next.js: test/e2e/app-dir/metadata-image-missing-default
// (vercel/next.js#102835). A shared component named like a metadata image
// route (`app/components/icon.tsx`) is a route because of its filename; an
// ES module without a default export fails the build, and `next dev` answers
// the route 500 with the same message. A re-exported default and a CommonJS
// module still serve the image.

const ROOT = "/project";
const ICON = `${ROOT}/app/components/icon.tsx`;
const MESSAGE =
  '"app/components/icon.tsx" is a metadata image route because of its filename. Export a default function that returns an image. If this is a component, rename the file or move it into a private folder such as "app/_components".\nRead more: https://nextjs.org/docs/app/api-reference/file-conventions/metadata/app-icons#using-icontsx-for-a-shared-component';

type TransformResult = { code: string; map: null } | null;
type TransformHandler = (this: unknown, code: string, id: string) => TransformResult;

function transformFor(routeFiles: readonly string[]) {
  const plugin = createMetadataImageDefaultExportPlugin({
    getRoot: () => ROOT,
    isMetadataImageRouteFile: (filePath) => routeFiles.includes(filePath),
  });
  const handler = (plugin.transform as { handler: TransformHandler }).handler;
  return (command: "build" | "serve", code: string, id: string) =>
    handler.call({ environment: { config: { command } } }, code, id);
}

describe("readModuleHasDefaultExport", () => {
  it.each([
    ["export default function Icon() {}", true],
    ["export default 1", true],
    ["const icon = () => null\nexport { icon as default }", true],
    ['export { default } from "./render-icon"', true],
    ['export { renderIcon as default } from "./render-icon"', true],
    ['export * as default from "./render-icon"', true],
    ["export function Icon() { return <svg /> }", false],
    ['export * from "./render-icon"', false],
    ['import { ImageResponse } from "next/og"\nconst x = ImageResponse', false],
  ])("reads %j as %s", (code, expected) => {
    expect(readModuleHasDefaultExport(code, ICON)).toBe(expected);
  });

  it.each([
    "module.exports = function icon() {}",
    "exports.default = function icon() {}",
    'import type { ReactNode } from "react"\nmodule.exports = () => null',
    "const icon = () => null\nexport = icon",
  ])("can't tell for a module that may be CommonJS: %j", (code) => {
    expect(readModuleHasDefaultExport(code, ICON)).toBeUndefined();
  });
});

describe("metadata image default export check", () => {
  const transform = transformFor([ICON]);
  const component = "export function Icon() {\n  return <svg />\n}\n";

  it("fails the build for a metadata image route without a default export", () => {
    expect(() => transform("build", component, ICON)).toThrow(MESSAGE);
  });

  it("checks a module id with a query", () => {
    expect(() => transform("build", component, `${ICON}?v=123`)).toThrow(MESSAGE);
  });

  it("gives the module a default that throws the error in dev", () => {
    const result = transform("serve", component, ICON);
    expect(result?.code.startsWith(component)).toBe(true);
    expect(result?.code).toContain("export default function __vinextMissingMetadataImageDefault()");
    expect(result?.code).toContain(`throw new Error(${JSON.stringify(MESSAGE)})`);
  });

  it("leaves a re-exported default alone", () => {
    expect(transform("build", 'export { default } from "./render-icon"\n', ICON)).toBeNull();
  });

  it("leaves a CommonJS module to the runtime check", () => {
    expect(
      transform("build", "module.exports = function icon() { return null }\n", ICON),
    ).toBeNull();
  });

  it("leaves files that are not metadata image routes alone", () => {
    expect(transform("build", component, `${ROOT}/app/_components/icon.tsx`)).toBeNull();
  });
});
