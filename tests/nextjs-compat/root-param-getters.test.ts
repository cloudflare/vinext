import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import vinext from "../../packages/vinext/src/index.js";
import { startProdServer } from "../../packages/vinext/src/server/prod-server.js";
import { APP_FIXTURE_DIR, fetchHtml, startFixtureServer } from "../helpers.js";
import { symlinkDir } from "../symlink-dir.js";

// https://github.com/vercel/next.js/blob/5ce27fa7f887a67365487775ceddbff8c0432824/test/e2e/app-dir/app-root-params-getters/simple.test.ts
let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-root-getters-"));
  symlinkDir(path.join(APP_FIXTURE_DIR, "node_modules"), path.join(root, "node_modules"));
  await fs.writeFile(path.join(root, "package.json"), '{"type":"module"}');
  const child = path.join(root, "app", "(shop)", "[lang]", "[region]", "catalog");
  await fs.mkdir(child, { recursive: true });
  await fs.writeFile(
    path.join(child, "layout.tsx"),
    `export default function Layout({ children }) { return <html><body>{children}</body></html>; }`,
  );
  await fs.writeFile(
    path.join(child, "page.tsx"),
    `import { lang, region } from "next/root-params";
     export default async function Page() { return <p>{[await lang(), await region()].join(":")}</p>; }`,
  );
});
afterAll(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true });
});

async function assertGetters(baseUrl: string) {
  for (const [lang, region] of [
    ["en", "us"],
    ["fr", "ca"],
  ]) {
    const { res, html } = await fetchHtml(baseUrl, `/${lang}/${region}/catalog`);
    expect(res.status).toBe(200);
    expect(html).toContain(`<p>${lang}:${region}</p>`);
  }
}

it("reads both root params below a group and static segment in dev", async () => {
  const { baseUrl, server } = await startFixtureServer(root);
  try {
    await assertGetters(baseUrl);
  } finally {
    await server.close();
  }
}, 60_000);

it("reads both root params below a group and static segment in production", async () => {
  const builder = await createBuilder({
    root,
    configFile: false,
    plugins: [vinext({ appDir: root })],
  });
  await builder.buildApp();
  const { server, port } = await startProdServer({
    host: "127.0.0.1",
    port: 0,
    outDir: path.join(root, "dist"),
  });
  try {
    await assertGetters(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}, 120_000);
