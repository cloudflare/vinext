/**
 * #1031 / vitejs/vite-plugin-react#1207: in dev, the browser can ask for the
 * client-package-proxy of a "use client" package before the RSC environment
 * has transformed that package (a tab left open across a dev-server restart).
 * @vitejs/plugin-rsc builds the proxy from `clientReferenceMetaMap`, which is
 * still empty for the package, and used to answer 500 with "Cannot read
 * properties of undefined (reading 'exportNames')". vinext transforms the
 * package in the RSC environment first, so the proxy is built as usual.
 */
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-cold-client-package-proxy");
const WORKSPACE_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");
const PROXY_PATH = "/@id/__x00__virtual:vite-rsc/client-package-proxy/cold-client-pkg";

// The package must sit in a real node_modules directory (not behind a
// symlink, which Vite resolves to its real path) for plugin-rsc to treat it
// as a package and serve it through the client-package-proxy.
async function createFixtureWithClientPackage(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-cold-client-pkg-"));
  await fs.cp(FIXTURE_DIR, root, { recursive: true });
  const nodeModules = path.join(root, "node_modules");
  await fs.mkdir(nodeModules);
  for (const entry of await fs.readdir(WORKSPACE_NODE_MODULES)) {
    await fs.symlink(path.join(WORKSPACE_NODE_MODULES, entry), path.join(nodeModules, entry));
  }
  const pkg = path.join(nodeModules, "cold-client-pkg");
  await fs.mkdir(pkg);
  await fs.writeFile(
    path.join(pkg, "package.json"),
    JSON.stringify({ name: "cold-client-pkg", version: "1.0.0", type: "module", main: "index.js" }),
  );
  await fs.writeFile(
    path.join(pkg, "index.js"),
    '"use client";\n\nexport function Widget() {\n  return "cold widget";\n}\n',
  );
  return root;
}

describe("client-package-proxy on a cold dev server (#1031)", () => {
  let root: string | undefined;

  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it("serves the proxy of a package no render has transformed yet", async () => {
    root = await createFixtureWithClientPackage();
    const { server, baseUrl } = await startFixtureServer(root, { appRouter: true });
    try {
      const response = await fetch(`${baseUrl}${PROXY_PATH}`);
      const text = await response.text();
      expect(text).not.toContain("exportNames");
      expect(response.status).toBe(200);
      expect(text).toMatch(/^export \{\s*Widget\s*\} from "/);

      // The page still renders through the same reference afterwards.
      const page = await fetch(`${baseUrl}/`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("cold widget");
    } finally {
      await server.close();
    }
  }, 120_000);
});
