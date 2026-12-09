import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createBuilder } from "vite";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { startFixtureServer } from "./helpers.js";

const imageTypes = ["icon", "apple-icon", "opengraph-image", "twitter-image"];
const pageExtensions = ["tsx", "ts", "jsx", "js", "mjs", "mts"];
const imageGenerator = "export function generateImageMetadata() { return [{ id: 'one' }]; }";
const imageHandler =
  'function image() { return new Response("<svg/>", { headers: { "Content-Type": "image/svg+xml" } }); }';
const namedExport = "export function Picture() { return null; }";
let root: string;

async function createFixture(files: Record<string, string>) {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-metadata-image-default-"));
  await fs.symlink(
    path.resolve(import.meta.dirname, "../node_modules"),
    path.join(root, "node_modules"),
    "junction",
  );
  for (const [name, contents] of Object.entries({
    "app/layout.tsx":
      "export default function Layout({ children }) { return <html><body>{children}</body></html>; }",
    "app/page.tsx": "export default function Page() { return <p>Metadata fixture home</p>; }",
    ...files,
  })) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, contents);
  }
}

async function buildFixture() {
  const builder = await createBuilder({
    root,
    configFile: false,
    plugins: [vinext({ appDir: root, nextConfig: { pageExtensions } })],
    logLevel: "silent",
  });
  await builder.buildApp();
}

function expectDiagnostic(message: string, file: string) {
  expect(message).toContain(`"${file}" is a metadata image route because of its filename.`);
  expect(message).toContain("Export a default function that returns an image.");
  expect(message).toContain(
    'rename the file or move it into a private folder such as "app/_components".',
  );
  expect(message).toContain(
    "https://nextjs.org/docs/app/api-reference/file-conventions/metadata/app-icons#using-icontsx-for-a-shared-component",
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

// Ported from Next.js:
// https://github.com/vercel/next.js/blob/fd00e804dee64f1c8c32fe6bf5db688a5a965fdb/test/e2e/app-dir/metadata-image-missing-default/metadata-image-missing-default.test.ts
// https://github.com/vercel/next.js/blob/fd00e804dee64f1c8c32fe6bf5db688a5a965fdb/test/development/acceptance-app/dynamic-metadata-error.test.ts
describe("metadata image route default exports", () => {
  it("reports missing and non-callable handlers only when the image routes are requested in dev", async () => {
    const files: Record<string, string> = {
      "app/page.tsx":
        "import { Picture } from './components/icon'; export default function Page() { return <p><Picture />Metadata fixture home</p>; }",
      "app/non-callable/icon.ts": "export default 1;",
      "app/robots.ts": namedExport,
      "app/sitemap.ts": namedExport,
      "app/manifest.ts": namedExport,
    };
    for (const type of imageTypes) {
      files[`app/components/${type}.tsx`] = namedExport;
      files[`app/generated/${type}.ts`] = imageGenerator;
    }
    await createFixture(files);

    const warnLog = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, baseUrl } = await startFixtureServer(root);
    const errorLog = vi.spyOn(server.config.logger, "error");
    try {
      const home = await fetch(baseUrl);
      expect(home.status).toBe(200);
      expect(await home.text()).toContain("Metadata fixture home");
      for (const route of ["/robots.txt", "/sitemap.xml", "/manifest.webmanifest"]) {
        const response = await fetch(baseUrl + route);
        expect(response.status, route).toBe(404);
        await response.text();
      }
      expect(errorLog).not.toHaveBeenCalled();
      expect(warnLog.mock.calls.flat().map(String).join("\n")).toContain(
        "Dynamic metadata route /robots.txt has no default export.",
      );

      const routes = [
        ...imageTypes.flatMap((type) => [
          { url: `/components/${type}`, file: `app/components/${type}.tsx` },
          { url: `/generated/${type}/one`, file: `app/generated/${type}.ts` },
        ]),
        { url: "/non-callable/icon", file: "app/non-callable/icon.ts" },
      ];
      for (const { url, file } of routes) {
        errorLog.mockClear();
        const response = await fetch(baseUrl + url);
        await response.text();
        expect(response.status, url).toBe(500);
        expectDiagnostic(errorLog.mock.calls.flat().map(String).join("\n"), file);
      }
      const homeAfterErrors = await fetch(baseUrl);
      expect(homeAfterErrors.status).toBe(200);
      await homeAfterErrors.text();
    } finally {
      await server.close();
    }
  }, 60_000);

  it.each(
    imageTypes.flatMap((type) => [
      { type, variant: "without a generator", code: namedExport },
      { type, variant: "with a generator", code: imageGenerator },
    ]),
  )(
    "rejects $type $variant during bundling",
    async ({ type, code }) => {
      const file = `app/components/${type}.tsx`;
      await createFixture({ [file]: code });
      const result = await buildFixture().catch((error: unknown) => error);
      expect(result).toBeInstanceOf(Error);
      expectDiagnostic(String(result), file);
    },
    60_000,
  );

  it.each([
    { name: "star re-export", code: "export * from './render';" },
    { name: "type-only default", code: "export type { Image as default } from './render';" },
    { name: "default interface", code: "export default interface Image {}" },
    { name: "local type alias", code: "type Image = () => Response; export { Image as default };" },
    { name: "side-effect import only", code: "import './render';" },
    { name: "empty static import only", code: "import {} from './render';" },
    { name: "explicit .mjs module", extension: "mjs", code: "void 0;" },
    { name: "explicit .mts module", extension: "mts", code: "void 0;" },
  ])(
    "rejects a $name without a runtime default",
    async ({ code, extension = "ts" }) => {
      const file = `app/components/icon.${extension}`;
      await createFixture({
        [file]: code,
        "app/components/render.ts": `${imageHandler}\nexport default image; export type Image = () => Response;`,
      });
      const result = await buildFixture().catch((error: unknown) => error);
      expect(result).toBeInstanceOf(Error);
      expectDiagnostic(String(result), file);
    },
    60_000,
  );

  it("builds valid default and CommonJS handlers and serves them in dev", async () => {
    const routes = [
      "/re-export/icon",
      "/named-re-export/icon",
      "/local-alias/icon",
      "/commonjs/icon",
      "/js-module/icon",
      "/ts-module/icon",
    ];
    await createFixture({
      "app/render.ts": `${imageHandler}\nexport { image, image as default };`,
      "app/re-export/icon.ts": "export { default } from '../render';",
      "app/named-re-export/icon.ts": "export { image as default } from '../render';",
      "app/local-alias/icon.ts": `${imageHandler}\nexport { image as default };`,
      "app/commonjs/icon.js": `${imageHandler}\nmodule.exports = image;`,
      "app/js-module/icon.mjs": `${imageHandler}\nexport default image;`,
      "app/ts-module/icon.mts": `${imageHandler}\nexport default image;`,
      "app/non-callable/icon.ts": "export default 1;",
      "app/non-callable-namespace/icon.ts": "export * as default from '../render';",
      "app/robots.ts": namedExport,
      "app/sitemap.ts": namedExport,
      "app/manifest.ts": namedExport,
      "app/_components/icon.ts": namedExport,
    });
    await buildFixture();
    const { server, baseUrl } = await startFixtureServer(root, {
      nextConfig: { pageExtensions },
    });
    try {
      for (const route of routes) {
        const response = await fetch(baseUrl + route);
        expect(response.status, route).toBe(200);
        expect(response.headers.get("content-type")).toBe("image/svg+xml");
        expect(await response.text()).toContain("<svg");
      }
    } finally {
      await server.close();
    }
  }, 60_000);

  it("builds CommonJS handlers with TypeScript type-only imports", async () => {
    await createFixture({
      "app/image-types.ts": "export type Image = () => Response;",
      "app/type-import/icon.ts": `import type { Image } from '../image-types';\n${imageHandler}\nmodule.exports = image satisfies Image;`,
      "app/inline-type-import/icon.ts": `import { type Image } from '../image-types';\n${imageHandler}\nmodule.exports = image satisfies Image;`,
    });
    await buildFixture();
  }, 60_000);
});
