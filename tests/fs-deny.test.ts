import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toSlash } from "pathslash";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { getBuildOutputFsDeny } from "../packages/vinext/src/build/fs-deny.js";

// The dev server behavior these globs give is covered against real builds in
// tests/build-outdir.test.ts.

describe("getBuildOutputFsDeny", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-fs-deny-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("denies each output directory as given and after resolving symlinks", () => {
    const real = fs.realpathSync.native(root);
    const deny = getBuildOutputFsDeny({
      root,
      outputDirs: ["dist", "dist", path.join(root, "out")],
      protectedDirs: {},
    });
    const dirs = [path.join(root, "dist"), path.join(real, "dist")];
    dirs.push(path.join(root, "out"), path.join(real, "out"));
    expect(new Set(deny)).toEqual(new Set(dirs.map((dir) => `${toSlash(dir)}/**`)));
    expect(deny).toHaveLength(new Set(deny).size);
  });

  it("escapes glob syntax in a path", () => {
    const deny = getBuildOutputFsDeny({
      root,
      outputDirs: ["out (1)[x]{a,b}!"],
      protectedDirs: {},
    });
    expect(deny[0]).toBe(`${toSlash(root)}/${String.raw`out \(1\)\[x\]\{a,b\}\!`}/**`);
  });

  // A backslash is a path separator on Windows, so only POSIX has one in a name.
  it.skipIf(process.platform === "win32")("escapes a backslash in a path", () => {
    const deny = getBuildOutputFsDeny({ root, outputDirs: [String.raw`out\1`], protectedDirs: {} });
    expect(deny[0]).toBe(`${path.join(root, String.raw`out\\1`)}/**`);
  });

  it("skips a directory whose glob would match the project or its sources", () => {
    expect(
      getBuildOutputFsDeny({
        root,
        // Vite matches deny globs ignoring case, so APP would match app/ too.
        outputDirs: [".", "..", "app", "public/build", "APP", "App/build"],
        protectedDirs: { app: "app", public: "public" },
      }),
    ).toEqual([]);
  });

  it("skips a directory whose glob would match a path differing from it only in case", () => {
    fs.mkdirSync(path.join(root, "lib"));
    const deny = getBuildOutputFsDeny({ root, outputDirs: ["LIB", "LIB/out"], protectedDirs: {} });
    // Where the file system ignores case, LIB is lib, so its real path is denied.
    expect(deny.filter((glob) => glob.includes("/LIB/"))).toEqual([]);
  });

  it("compares paths ignoring case the way Vite matches deny globs", () => {
    // Lowercasing folds the Kelvin sign to k; Vite's match ignoring case doesn't.
    const deny = getBuildOutputFsDeny({
      root,
      outputDirs: ["Kbuild"],
      protectedDirs: { app: "\u212Abuild" },
    });
    expect(deny).toContain(`${toSlash(root)}/Kbuild/**`);
  });

  it("keeps a directory beside the sources", () => {
    const deny = getBuildOutputFsDeny({
      root,
      outputDirs: ["app-out", "ap", "ap@"],
      protectedDirs: { app: "app" },
    });
    expect(deny).toEqual(
      expect.arrayContaining(
        ["app-out", "ap", String.raw`ap\@`].map((dir) => `${toSlash(root)}/${dir}/**`),
      ),
    );
  });
});
