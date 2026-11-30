import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { startFixtureServer } from "./helpers.js";

// Ported from Next.js: test/e2e/dynamic-optional-routing ("should fall back to
// top-level catch-all"). A `getStaticPaths` page with `fallback: false`
// answers only the paths it lists; for any other path Next.js's router keeps
// resolving with the next dynamic route that matches it
// (packages/next/src/server/lib/router-utils/resolve-routes.ts), here the
// top-level optional catch-all. Only when none matches is it a 404.

function writeFixtureFile(root: string, filePath: string, content: string): void {
  const absolutePath = path.join(root, filePath);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  fs.writeFileSync(absolutePath, content);
}

function createFixture(withTopLevelCatchAll: boolean): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-static-paths-fallthrough-"));
  fs.symlinkSync(
    path.resolve(import.meta.dirname, "../node_modules"),
    path.join(root, "node_modules"),
    "dir",
  );
  writeFixtureFile(
    root,
    "package.json",
    JSON.stringify({ name: "static-paths-fallthrough", private: true, type: "module" }),
  );
  writeFixtureFile(
    root,
    "pages/get-static-paths/[[...slug]].js",
    `export async function getStaticPaths() {
  return { paths: [{ params: { slug: ["p1"] } }], fallback: false };
}
export async function getStaticProps({ params }) {
  return { props: { params } };
}
export default function Page({ params }) {
  return <div id="route">gsp route: [{params.slug.join("|")}]</div>;
}
`,
  );
  if (withTopLevelCatchAll) {
    writeFixtureFile(
      root,
      "pages/[[...optionalName]].js",
      `export async function getServerSideProps({ query }) {
  return { props: { query } };
}
export default function Page({ query }) {
  return <div id="route">top level route param: [{(query.optionalName ?? []).join("|")}]</div>;
}
`,
    );
  }
  return root;
}

async function startServer(
  root: string,
  mode: "development" | "production",
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  if (mode === "development") {
    const started = await startFixtureServer(root);
    return { baseUrl: started.baseUrl, close: () => started.server.close() };
  }
  const builder = await createBuilder({
    root,
    configFile: false,
    plugins: [vinext({ appDir: root })],
    logLevel: "silent",
  });
  await builder.buildApp();
  const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
  const { server } = await startProdServer({
    port: 0,
    host: "127.0.0.1",
    outDir: path.join(root, "dist"),
    noCompression: true,
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind a port");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe.each(["development", "production"] as const)(
  "fallback: false paths fall through to the next matching route (%s)",
  (mode) => {
    const roots: string[] = [];
    const servers: { close: () => Promise<void> }[] = [];
    let withCatchAll: string;
    let withoutCatchAll: string;

    beforeAll(async () => {
      const first = createFixture(true);
      const second = createFixture(false);
      roots.push(first, second);
      const a = await startServer(first, mode);
      const b = await startServer(second, mode);
      servers.push(a, b);
      withCatchAll = a.baseUrl;
      withoutCatchAll = b.baseUrl;
    }, 180_000);

    afterAll(async () => {
      for (const server of servers) await server.close();
      for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
    });

    it("renders a listed path with its own page", async () => {
      const html = await (await fetch(`${withCatchAll}/get-static-paths/p1`)).text();
      expect(html).toContain("gsp route: [p1]");
    });

    it("renders an unlisted path with the top-level catch-all", async () => {
      const res = await fetch(`${withCatchAll}/get-static-paths/hello/world`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("top level route param: [get-static-paths|hello|world]");
    });

    it("answers 404 when no other route matches", async () => {
      const res = await fetch(`${withoutCatchAll}/get-static-paths/hello/world`);
      expect(res.status).toBe(404);
    });
  },
);
