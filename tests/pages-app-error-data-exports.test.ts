/**
 * Data exports in `_app` and `_error` stay out of the Pages Router client
 * build, like a page's.
 *
 * Next.js runs its client data-export transform (next-ssg-transform) on every
 * file under pages/: `isPageFile = filename.startsWith(pagesDir)` in
 * packages/next/src/build/webpack/loaders/next-swc-loader.ts. vinext skipped
 * `_app`, `_document` and `_error`, so a `getStaticProps` in `_app` (which
 * neither framework calls) or a `getServerSideProps` in `_error` shipped to
 * the browser with the server modules it imports.
 *
 * Ported from cloudflare/vinext#4644.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { build } from "vite-plus";
import vinext from "../packages/vinext/src/index.js";

async function readClientJavaScript(dir: string): Promise<string> {
  const files = (await fs.readdir(dir, { recursive: true })).filter((file) => file.endsWith(".js"));
  const sources = await Promise.all(files.map((file) => fs.readFile(path.join(dir, file), "utf8")));
  return sources.join("\n");
}

describe("Pages Router _app and _error data exports", () => {
  let root: string;
  let client: string;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-pages-app-data-exports-"));
    await fs.symlink(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(root, "node_modules"),
      "junction",
    );
    await fs.mkdir(path.join(root, "pages"));
    await fs.mkdir(path.join(root, "lib"));
    await fs.writeFile(
      path.join(root, "lib", "server-helper.ts"),
      `export const serverHelper = "APP_SERVER_HELPER_MARKER";\n`,
    );
    await fs.writeFile(
      path.join(root, "pages", "index.tsx"),
      `export default function Home() { return <p>home</p>; }\n`,
    );
    await fs.writeFile(
      path.join(root, "pages", "_app.tsx"),
      `import { serverHelper } from "../lib/server-helper";
export default function App({ Component, pageProps }) {
  return <div data-marker="APP_COMPONENT_MARKER"><Component {...pageProps} /></div>;
}
export async function getStaticProps() {
  return { props: { value: serverHelper, other: "APP_STATIC_PROPS_MARKER" } };
}
`,
    );
    await fs.writeFile(
      path.join(root, "pages", "_error.tsx"),
      `export default function ErrorPage() { return <p data-marker="ERROR_COMPONENT_MARKER">error</p>; }
export async function getServerSideProps() {
  return { props: { value: "ERROR_SERVER_PROPS_MARKER" } };
}
`,
    );
    const outDir = path.join(root, "dist", "client");
    await build({
      root,
      configFile: false,
      plugins: [vinext({ disableAppRouter: true })],
      logLevel: "silent",
      build: {
        outDir,
        manifest: true,
        rolldownOptions: { input: "virtual:vinext-client-entry" },
      },
    });
    client = await readClientJavaScript(outDir);
  }, 120_000);

  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it("strips _app's getStaticProps and the server module it imports", () => {
    expect(client).toContain("APP_COMPONENT_MARKER");
    expect(client).not.toContain("APP_STATIC_PROPS_MARKER");
    expect(client).not.toContain("APP_SERVER_HELPER_MARKER");
  });

  it("strips _error's getServerSideProps", () => {
    expect(client).toContain("ERROR_COMPONENT_MARKER");
    expect(client).not.toContain("ERROR_SERVER_PROPS_MARKER");
  });
});
