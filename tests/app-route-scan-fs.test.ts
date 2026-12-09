import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAppRouteGraph } from "../packages/vinext/src/routing/app-route-graph.js";
import {
  createValidFileMatcher,
  listStemsWithExtensions,
  scanStemsWithExtensions,
} from "../packages/vinext/src/routing/file-matcher.js";
import { createScanFs } from "../packages/vinext/src/routing/scan-fs.js";

type CountedFsCall = "readdirSync" | "existsSync" | "statSync" | "lstatSync";

// Counts the filesystem calls a route scan makes. Every module under test
// reads node:fs through this mock (default and named imports alike), and the
// calls pass through to the real filesystem.
const fsCalls = vi.hoisted(() => ({
  recording: false,
  readdirSync: [] as string[],
  existsSync: [] as string[],
  statSync: [] as string[],
  lstatSync: [] as string[],
  glob: 0,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const counted = <Name extends CountedFsCall>(name: Name) =>
    ((...args: unknown[]) => {
      if (fsCalls.recording) fsCalls[name].push(String(args[0]));
      return (actual[name] as (...a: unknown[]) => unknown)(...args);
    }) as (typeof actual)[Name];
  const overrides = {
    readdirSync: counted("readdirSync"),
    existsSync: counted("existsSync"),
    statSync: counted("statSync"),
    lstatSync: counted("lstatSync"),
  };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    glob: ((...args: unknown[]) => {
      if (fsCalls.recording) fsCalls.glob++;
      return (actual.glob as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.glob,
  };
});

const PAGE = "export default function Page() { return null; }\n";
const LAYOUT = "export default function Layout({ children }) { return children; }\n";
const ROUTE = "export async function GET() { return Response.json({ ok: true }); }\n";

const tempRoots: string[] = [];

async function tempDir(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "vinext-route-scan-fs-"));
  tempRoots.push(root);
  return root;
}

async function writeFiles(dir: string, files: Record<string, string>): Promise<void> {
  for (const [file, contents] of Object.entries(files)) {
    const filePath = path.join(dir, file);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, contents);
  }
}

function countFolders(dir: string): number {
  let count = 1;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) count += countFolders(path.join(dir, entry.name));
  }
  return count;
}

// The same exclusion buildAppRouteGraph applies to its page/route/layout walk.
const excludeAppDir = (name: string) =>
  (name.startsWith("@") && name !== "@children") ||
  name.startsWith("_") ||
  /^\((?:\.{1,3}|\.\.\)\(\.\.)\)/.test(name);

beforeEach(() => {
  fsCalls.recording = false;
  fsCalls.readdirSync = [];
  fsCalls.existsSync = [];
  fsCalls.statSync = [];
  fsCalls.lstatSync = [];
  fsCalls.glob = 0;
});

afterEach(async () => {
  for (const root of tempRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("App route scan filesystem reads", () => {
  it("reads each folder once and probes no file, however many routes share it", async () => {
    // Every section has nested dynamic pages, a route group, a slot with an
    // intercept, boundaries and a private folder: each route walks its
    // ancestors for layouts, templates, boundaries and slots. Before the scan
    // answered those lookups from folder listings, it made one `existsSync`
    // per (folder, convention, extension) for each route, plus a glob walk
    // and a second walk for strict route matching.
    const root = await tempDir();
    const appDir = path.join(root, "app");
    const files: Record<string, string> = {
      "layout.tsx": LAYOUT,
      "page.tsx": PAGE,
      "loading.tsx": PAGE,
      "error.tsx": PAGE,
      "not-found.tsx": PAGE,
    };
    const sections = 12;
    for (let index = 0; index < sections; index++) {
      const section = `section-${index}`;
      Object.assign(files, {
        [`${section}/layout.tsx`]: LAYOUT,
        [`${section}/page.tsx`]: PAGE,
        [`${section}/template.tsx`]: LAYOUT,
        [`${section}/[id]/page.tsx`]: PAGE,
        [`${section}/[id]/loading.tsx`]: PAGE,
        [`${section}/[id]/error.tsx`]: PAGE,
        [`${section}/[id]/deep/[slug]/page.tsx`]: PAGE,
        [`${section}/(group)/grouped/page.tsx`]: PAGE,
        [`${section}/@modal/default.tsx`]: PAGE,
        [`${section}/@modal/(.)[id]/page.tsx`]: PAGE,
        [`${section}/api/route.ts`]: ROUTE,
        [`${section}/_private/helper.tsx`]: PAGE,
      });
    }
    await writeFiles(appDir, files);
    const folders = countFolders(appDir);

    fsCalls.recording = true;
    const graph = await buildAppRouteGraph(appDir, createValidFileMatcher());
    fsCalls.recording = false;

    expect(graph.routes.map((route) => route.pattern)).toEqual(
      expect.arrayContaining(["/", "/section-0/:id", "/section-11/:id/deep/:slug"]),
    );
    expect(graph.routes.length).toBe(1 + sections * 5);

    // Bounded by the folders: no folder twice, nothing outside the app.
    expect(new Set(fsCalls.readdirSync).size).toBe(fsCalls.readdirSync.length);
    expect(fsCalls.readdirSync.length).toBeLessThanOrEqual(folders);
    for (const dir of fsCalls.readdirSync) {
      expect(dir === appDir || dir.startsWith(`${appDir}/`)).toBe(true);
    }
    // No per-file probes and no glob walk: no entry here is a symlink, the
    // one kind of entry a listing can't answer for.
    expect(fsCalls.existsSync).toEqual([]);
    expect(fsCalls.statSync).toEqual([]);
    expect(fsCalls.lstatSync).toEqual([]);
    expect(fsCalls.glob).toBe(0);
  });
});

describe("listStemsWithExtensions", () => {
  async function expectSameAsGlob(
    cwd: string,
    extensions: readonly string[],
    keepDeclarationFiles: readonly ("page" | "route" | "layout")[] = ["layout"],
  ): Promise<void> {
    const stems = ["page", "route", "layout"] as const;
    const fromGlob = await scanStemsWithExtensions(stems, cwd, extensions, excludeAppDir, {
      keepDeclarationFiles,
    });
    const fromListings = listStemsWithExtensions(
      createScanFs(cwd).readDir,
      stems,
      cwd,
      extensions,
      excludeAppDir,
      { keepDeclarationFiles },
    );
    expect(fromListings).toEqual(fromGlob);
  }

  it("lists the same files in the same order as node's glob", async () => {
    // Dot folders (reached only through the pattern's `.*` branch, so pushed
    // after their siblings), folders nested under them, excluded slots,
    // private folders and interception markers, symlinks (a folder glob
    // doesn't enter, a file it lists), declaration files and several
    // extensions in one folder.
    const root = await tempDir();
    const appDir = path.join(root, "app");
    await writeFiles(appDir, {
      "page.tsx": PAGE,
      "page.js": PAGE,
      "route.ts": ROUTE,
      "layout.tsx": LAYOUT,
      "layout.d.ts": "",
      "page.d.ts": "",
      "a/page.tsx": PAGE,
      "a/layout.tsx": LAYOUT,
      "a/b/page.ts": PAGE,
      "a/b/route.js": ROUTE,
      "a/.hidden/page.tsx": PAGE,
      "a/.hidden/x/page.tsx": PAGE,
      "a/.hidden/x/.y/z/page.tsx": PAGE,
      "c/layout.js": LAYOUT,
      "c/d/page.tsx": PAGE,
      ".well-known/page.tsx": PAGE,
      ".well-known/nested/page.tsx": PAGE,
      "z/page.tsx": PAGE,
      "(group)/layout.tsx": LAYOUT,
      "(group)/page.tsx": PAGE,
      "@slot/page.tsx": PAGE,
      "@children/page.tsx": PAGE,
      "_private/page.tsx": PAGE,
      "(.)intercepted/page.tsx": PAGE,
      "(..)(..)deep/page.tsx": PAGE,
      "m/page.mdx": PAGE,
      "m/page.page.tsx": PAGE,
    });
    await symlink(path.join(appDir, "a"), path.join(appDir, "linked"));
    await symlink(path.join(appDir, "z", "page.tsx"), path.join(appDir, "z", "route.tsx"));

    await expectSameAsGlob(appDir, ["tsx", "ts", "jsx", "js"]);
    await expectSameAsGlob(appDir, ["mdx", "tsx", "page.tsx", "ts"]);
    await expectSameAsGlob(appDir, ["tsx", "d.ts", "ts"], []);
    await expectSameAsGlob(appDir, ["tsx", "tsx", "js"]);
    await expectSameAsGlob(path.join(root, "missing"), ["tsx"]);
  });

  it("lists the app-basic fixture like node's glob", async () => {
    const appBasic = path.resolve(import.meta.dirname, "./fixtures/app-basic/app");
    await expectSameAsGlob(appBasic, ["tsx", "ts", "jsx", "js"]);
  });
});

describe("createScanFs", () => {
  it("answers missing folders from the parent's listing, without reading them", async () => {
    const root = await tempDir();
    await writeFiles(root, { "a/page.tsx": PAGE, "a/file.txt": "" });
    const scanFs = createScanFs(root);

    fsCalls.recording = true;
    expect(scanFs.readDir(path.join(root, "missing", "deeper"))).toEqual([]);
    expect(scanFs.readDir(path.join(root, "a", "file.txt"))).toEqual([]);
    expect(scanFs.exists(path.join(root, "missing"))).toBe(false);
    expect(scanFs.exists(path.join(root, "a"))).toBe(true);
    expect(scanFs.has(path.join(root, "a"), "page.tsx")).toBe(true);
    expect(scanFs.has(path.join(root, "a"), "page.ts")).toBe(false);
    expect(
      scanFs
        .readDir(path.join(root, "a"))
        .map((entry) => entry.name)
        .sort(),
    ).toEqual(["file.txt", "page.tsx"]);
    fsCalls.recording = false;

    expect(fsCalls.readdirSync).toEqual([root, path.join(root, "a")]);
    expect(fsCalls.existsSync).toEqual([]);
  });

  it("asks once whether a symlink's target exists", async () => {
    const root = await tempDir();
    await writeFiles(root, { "real/page.tsx": PAGE });
    await symlink(path.join(root, "real", "page.tsx"), path.join(root, "page.tsx"));
    await symlink(path.join(root, "nowhere.tsx"), path.join(root, "broken.tsx"));
    await symlink(path.join(root, "real"), path.join(root, "linked"));
    const scanFs = createScanFs(root);

    fsCalls.recording = true;
    expect(scanFs.has(root, "page.tsx")).toBe(true);
    expect(scanFs.has(root, "page.tsx")).toBe(true);
    expect(scanFs.has(root, "broken.tsx")).toBe(false);
    expect(scanFs.readDir(path.join(root, "linked")).map((entry) => entry.name)).toEqual([
      "page.tsx",
    ]);
    fsCalls.recording = false;

    expect(fsCalls.existsSync).toEqual([
      path.join(root, "page.tsx"),
      path.join(root, "broken.tsx"),
    ]);
    expect(fsCalls.readdirSync).toEqual([root, path.join(root, "linked")]);
  });
});
