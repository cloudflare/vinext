/**
 * Dev SSR when the app and vinext resolve different physical React copies
 * (#848).
 *
 * The checked-in fixture is copied to a temp dir whose node_modules holds its
 * own physical copy of react and react-dom; every other package is a symlink
 * to the workspace's. vinext runs from source, so a bare `react` /
 * `react-dom/server` import in vinext's own Node-side modules keeps resolving
 * the workspace copy, while the app's modules get the app's copy through
 * `resolve.dedupe`. Hookful components must still SSR: the renderer has to be
 * the app's React.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { ViteDevServer } from "vite";
import { startFixtureServer } from "./helpers.js";
import { symlinkDir } from "./symlink-dir.js";

const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");
const SPLIT_PACKAGES = new Set(["react", "react-dom"]);

const tmpDirs: string[] = [];

function createSplitReactFixture(fixtureName: string): string {
  const sourceDir = path.resolve(import.meta.dirname, "fixtures", fixtureName);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `vinext-${fixtureName}-`));
  tmpDirs.push(tmpDir);
  fs.cpSync(sourceDir, tmpDir, { recursive: true });

  const nodeModules = path.join(tmpDir, "node_modules");
  fs.mkdirSync(nodeModules);
  for (const entry of fs.readdirSync(ROOT_NODE_MODULES)) {
    if (entry.startsWith(".") || SPLIT_PACKAGES.has(entry)) continue;
    symlinkDir(path.join(ROOT_NODE_MODULES, entry), path.join(nodeModules, entry));
  }
  // A second physical copy of React, owned by the app.
  for (const pkg of SPLIT_PACKAGES) {
    fs.cpSync(fs.realpathSync(path.join(ROOT_NODE_MODULES, pkg)), path.join(nodeModules, pkg), {
      recursive: true,
      dereference: true,
    });
  }
  // react-dom's own dependency.
  const reactDomReal = fs.realpathSync(path.join(ROOT_NODE_MODULES, "react-dom"));
  symlinkDir(
    fs.realpathSync(path.join(reactDomReal, "..", "scheduler")),
    path.join(nodeModules, "scheduler"),
  );

  const appReact = createRequire(path.join(tmpDir, "package.json")).resolve("react");
  const vinextReact = createRequire(
    path.resolve(import.meta.dirname, "../packages/vinext/package.json"),
  ).resolve("react");
  expect(fs.realpathSync(appReact)).not.toBe(fs.realpathSync(vinextReact));
  return tmpDir;
}

let server: ViteDevServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("dev SSR with a split React install", () => {
  it("App Router: a hookful client component SSRs with the app's React", async () => {
    const started = await startFixtureServer(createSplitReactFixture("app-split-react"), {
      appRouter: true,
    });
    server = started.server;
    const res = await fetch(`${started.baseUrl}/`);
    const html = await res.text();
    expect(html).not.toContain("Invalid hook call");
    expect(res.status).toBe(200);
    expect(html).toContain("split-react-ok");
  }, 120_000);

  it("Pages Router: a hookful page and _document SSR with the app's React", async () => {
    const started = await startFixtureServer(createSplitReactFixture("pages-split-react"));
    server = started.server;
    const res = await fetch(`${started.baseUrl}/`);
    const html = await res.text();
    expect(html).not.toContain("Invalid hook call");
    expect(res.status).toBe(200);
    expect(html).toContain("split-react-ok");
    expect(html).toContain('content="split-react-document-ok"');
  }, 120_000);

  it("Pages Router: a hookful 404 page renders with the app's React", async () => {
    const started = await startFixtureServer(createSplitReactFixture("pages-split-react"));
    server = started.server;
    const res = await fetch(`${started.baseUrl}/missing`);
    const html = await res.text();
    expect(html).not.toContain("Invalid hook call");
    expect(res.status).toBe(404);
    expect(html).toContain("split-react-404-ok");
    expect(html).toContain('content="split-react-document-ok"');
  }, 120_000);
});
