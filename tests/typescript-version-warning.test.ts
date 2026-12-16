/**
 * Ported from Next.js: test/e2e/typescript-version-warning/typescript-version-warning.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/typescript-version-warning/typescript-version-warning.test.ts
 *
 * `next build` and `next dev` warn, without failing, when a TypeScript project
 * has a `typescript` older than 5.1.0 installed (lib/verify-typescript-setup.ts).
 * The fixture checks in a stub `typescript` 4.0.6 package.
 */
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveConfig } from "vite";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  getTypeScriptVersionWarning,
  isOlderThanMinimumTypeScript,
  isTypeScriptIntentFile,
} from "../packages/vinext/src/build/verify-typescript-version.js";
import { buildPagesFixture, startFixtureServer } from "./helpers.js";
import { symlinkDir } from "./symlink-dir.js";
import { createValidFileMatcher } from "../packages/vinext/src/routing/file-matcher.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/pages-typescript-version-warning");
// JavaScript pages only, with the same stub, plus link targets outside pages/.
const TRANSITION_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-typescript-version-dev-transition",
);
const WARNING =
  "Minimum recommended TypeScript version is v5.1.0, older versions can potentially be incompatible with Next.js. Detected: 4.0.6";

describe("TypeScript version warning", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("warns during the build and still builds", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const entry = await buildPagesFixture(FIXTURE_DIR);
    expect((await fs.stat(entry)).isFile()).toBe(true);
    expect(warn.mock.calls.map((call) => String(call[0]))).toContain(`[vinext] ${WARNING}`);
  }, 60_000);

  it("warns for the dev server but not vite preview, like next dev and next start", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const resolve = (isPreview: boolean) =>
      resolveConfig(
        { root: FIXTURE_DIR, configFile: false, plugins: [vinext()], logLevel: "silent" },
        "serve",
        "development",
        "development",
        isPreview,
      );
    await resolve(true);
    expect(warn.mock.calls.map((call) => String(call[0]))).not.toContain(`[vinext] ${WARNING}`);
    await resolve(false);
    expect(warn.mock.calls.map((call) => String(call[0]))).toContain(`[vinext] ${WARNING}`);
  }, 60_000);

  it("skips the nested hybrid Pages build only, not others sharing the build ID", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const resolve = (options: Record<string, unknown>) =>
      resolveConfig(
        { root: FIXTURE_DIR, configFile: false, plugins: [vinext(options)], logLevel: "silent" },
        "build",
        "production",
        "production",
      );
    const previous = process.env.__VINEXT_SHARED_BUILD_ID;
    process.env.__VINEXT_SHARED_BUILD_ID = "shared-build-id";
    try {
      await resolve({ __skipBuildLifecycle: true });
      expect(warn.mock.calls.map((call) => String(call[0]))).not.toContain(`[vinext] ${WARNING}`);
      await resolve({});
      expect(warn.mock.calls.map((call) => String(call[0]))).toContain(`[vinext] ${WARNING}`);
    } finally {
      if (previous === undefined) delete process.env.__VINEXT_SHARED_BUILD_ID;
      else process.env.__VINEXT_SHARED_BUILD_ID = previous;
    }
  }, 60_000);

  it("counts an added file only with a configured page extension, like next dev", () => {
    const matcher = createValidFileMatcher(["js"]);
    const check = {
      root: TRANSITION_DIR,
      intentDirs: [path.join(TRANSITION_DIR, "pages")],
      isPageFile: (filePath: string) => matcher.isPageFile(filePath),
    };
    expect(isTypeScriptIntentFile(path.join(TRANSITION_DIR, "pages/added.tsx"), check)).toBe(false);
    expect(isTypeScriptIntentFile(path.join(TRANSITION_DIR, "tsconfig.json"), check)).toBe(true);
  });

  it("treats a .tsx page as a TypeScript project", () => {
    expect(
      getTypeScriptVersionWarning({
        root: FIXTURE_DIR,
        intentDirs: [path.join(FIXTURE_DIR, "pages")],
      }),
    ).toBe(WARNING);
  });

  it("doesn't warn without a tsconfig or TypeScript files", () => {
    expect(getTypeScriptVersionWarning({ root: FIXTURE_DIR, intentDirs: [] })).toBeNull();
  });

  it.each([
    ["4.0.6", true],
    ["5.0.4", true],
    ["5.1.0-beta", true],
    ["5.1.0", false],
    ["5.9.3", false],
    ["6.0.0-dev.20260101", false],
  ])("TypeScript %s is older than 5.1.0: %s", (version, older) => {
    expect(isOlderThanMinimumTypeScript(version)).toBe(older);
  });

  it("warns once when the first TypeScript page appears in a running dev server", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const warnings = () =>
      warn.mock.calls.map((call) => String(call[0])).filter((m) => m === `[vinext] ${WARNING}`);
    const added = path.join(TRANSITION_DIR, "pages/added.tsx");
    const { server } = await startFixtureServer(TRANSITION_DIR, { appDir: null, listen: false });
    try {
      expect(warnings()).toHaveLength(0);
      await fs.writeFile(added, "export default function Added() {\n  return null;\n}\n");
      // Next's dev bundler checks TypeScript again on this transition
      // (server/lib/router-utils/setup-dev-bundler.ts).
      server.watcher.emit("add", added);
      server.watcher.emit("add", added);
      expect(warnings()).toHaveLength(1);
    } finally {
      await server.close();
      await fs.rm(added, { force: true });
    }
  }, 60_000);

  // The dev watcher reports native separators, which on Windows differ from
  // pathslash's output.
  it.runIf(process.platform === "win32")("matches a watcher path with native separators", () => {
    const check = { root: TRANSITION_DIR, intentDirs: [path.join(TRANSITION_DIR, "pages")] };
    expect(isTypeScriptIntentFile(path.join(TRANSITION_DIR, "tsconfig.json"), check)).toBe(true);
    expect(isTypeScriptIntentFile(path.join(TRANSITION_DIR, "pages", "a.tsx"), check)).toBe(true);
  });

  // Next's recursiveReadDir classifies a symlink by its target. Windows needs
  // extra privileges for file symlinks, so these run on POSIX.
  describe.skipIf(process.platform === "win32")("symlinks in pages/ or app/", () => {
    let pagesDir: string;
    const targets = path.join(TRANSITION_DIR, "link-targets");
    const check = () =>
      getTypeScriptVersionWarning({ root: TRANSITION_DIR, intentDirs: [pagesDir] });

    afterEach(() => {
      fsSync.rmSync(path.dirname(pagesDir), { recursive: true, force: true });
    });

    function linkedPagesDir(): string {
      const root = fsSync.mkdtempSync(path.join(os.tmpdir(), "vinext-ts-intent-links-"));
      pagesDir = path.join(root, "pages");
      fsSync.mkdirSync(pagesDir);
      return pagesDir;
    }

    it("follows a linked directory holding a TypeScript file", () => {
      symlinkDir(path.join(targets, "ts"), path.join(linkedPagesDir(), "linked"));
      expect(check()).toBe(WARNING);
    });

    it("skips a dangling link named *.ts", () => {
      fsSync.symlinkSync(
        path.join(targets, "missing.ts"),
        path.join(linkedPagesDir(), "broken.ts"),
      );
      expect(check()).toBeNull();
    });

    it("treats a directory link named *.ts as a directory", () => {
      symlinkDir(path.join(targets, "js"), path.join(linkedPagesDir(), "folder.ts"));
      expect(check()).toBeNull();
    });

    it("resolves TypeScript from the real root, like Next's resolveFrom()", () => {
      // link-targets/js has no node_modules; the stub sits above its real path.
      const linkedRoot = path.join(path.dirname(linkedPagesDir()), "root");
      symlinkDir(path.join(targets, "js"), linkedRoot);
      expect(
        getTypeScriptVersionWarning({ root: linkedRoot, intentDirs: [path.join(targets, "ts")] }),
      ).toBe(WARNING);
    });

    it("stops at a link cycle", () => {
      symlinkDir(linkedPagesDir(), path.join(pagesDir, "loop"));
      expect(check()).toBeNull();
    });
  });
});
