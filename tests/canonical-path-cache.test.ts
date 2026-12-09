import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createCanonicalPathCache } from "../packages/vinext/src/utils/canonical-path-cache.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function createFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-canonical-")));
  temporaryDirectories.push(root);
  const first = path.join(root, "first");
  const second = path.join(root, "second");
  fs.mkdirSync(first);
  fs.mkdirSync(second);
  fs.writeFileSync(path.join(first, "page.tsx"), "");
  fs.writeFileSync(path.join(second, "page.tsx"), "");
  const link = path.join(root, "link");
  fs.symlinkSync(first, link, "dir");
  return { root, first, second, link };
}

describe("createCanonicalPathCache", () => {
  it("returns the realpath, or the path itself when it does not exist", () => {
    const { first, link, root } = createFixture();
    const cache = createCanonicalPathCache();

    expect(cache.canonicalize(path.join(link, "page.tsx"))).toBe(
      path.join(first, "page.tsx").replaceAll("\\", "/"),
    );
    const missing = path.join(root, "missing.tsx");
    expect(cache.canonicalize(missing)).toBe(missing.replaceAll("\\", "/"));
  });

  it("keeps a result until it is cleared", () => {
    const { first, second, link } = createFixture();
    const cache = createCanonicalPathCache();
    const page = path.join(link, "page.tsx");
    expect(cache.canonicalize(page)).toBe(path.join(first, "page.tsx").replaceAll("\\", "/"));

    // Retarget the symlink: the cached path stands until the owner clears it
    // (a new build, a watched change, a new config).
    fs.rmSync(link);
    fs.symlinkSync(second, link, "dir");
    expect(cache.canonicalize(page)).toBe(path.join(first, "page.tsx").replaceAll("\\", "/"));

    cache.clear();
    expect(cache.canonicalize(page)).toBe(path.join(second, "page.tsx").replaceAll("\\", "/"));
  });
});
