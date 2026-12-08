import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { findSharpPackage } from "../packages/vinext/src/server/image-sharp.js";

// Next.js requires `sharp` from its own package, which lists it as an optional
// dependency (packages/next/package.json, server/image-optimizer/transform.ts),
// so an app that only installs `next` still optimizes images with it.
describe("findSharpPackage", () => {
  function writePackage(dir: string, name: string): void {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name }));
  }

  /** An app laid out as pnpm installs it: `next` a symlink into the store. */
  function pnpmApp(): { app: string; store: string } {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-sharp-")));
    const app = path.join(root, "app");
    const store = path.join(app, "node_modules", ".pnpm", "next@16.4.6", "node_modules");
    writePackage(path.join(store, "next"), "next");
    fs.symlinkSync(path.join(store, "next"), path.join(app, "node_modules", "next"), "dir");
    return { app, store };
  }

  it("finds the sharp an app's pnpm-installed next depends on", () => {
    const { app, store } = pnpmApp();
    writePackage(path.join(store, "sharp"), "sharp");
    expect(findSharpPackage(app)).toBe(path.join(store, "sharp"));
  });

  it("prefers the app's own sharp", () => {
    const { app, store } = pnpmApp();
    writePackage(path.join(store, "sharp"), "sharp");
    writePackage(path.join(app, "node_modules", "sharp"), "sharp");
    expect(findSharpPackage(app)).toBe(path.join(app, "node_modules", "sharp"));
  });

  it("finds none when neither the app nor its next has sharp", () => {
    const { app } = pnpmApp();
    expect(findSharpPackage(app)).toBeNull();
  });
});
