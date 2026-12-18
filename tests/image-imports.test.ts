import { describe, it, expect } from "vite-plus/test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import vinext from "../packages/vinext/src/index.js";
import { getBlurImage, loadAppSharp } from "../packages/vinext/src/image/static-image-blur.js";
import { toSlash } from "pathslash";
import type { Plugin } from "vite-plus";

// ── Helpers ───────────────────────────────────────────────────
const IMAGES_DIR = path.resolve(import.meta.dirname, "./fixtures/images");
const PNG_PATH = path.join(IMAGES_DIR, "test-4x3.png");
const JPG_PATH = path.join(IMAGES_DIR, "test-8x6.jpg");
const ANIMATED_WEBP_PATH = path.join(IMAGES_DIR, "animated.webp");
const TIFF_PATH = path.join(IMAGES_DIR, "test-8x6.tiff");

/**
 * A JPEG APP1 EXIF segment whose IFD0 holds Orientation and an EXIF IFD
 * pointer, where the EXIF IFD points back at itself through a GPS IFD pointer
 * (a sub-IFD cycle). 56 bytes of TIFF: header (8), IFD0 at 8 (2 + 2*12 + 4),
 * EXIF IFD at 38 (2 + 12 + 4).
 */
function exifApp1WithCycle(orientation: number): Buffer {
  const tiff = Buffer.alloc(56);
  const entry = (at: number, tag: number, type: number, value: number) => {
    tiff.writeUInt16LE(tag, at);
    tiff.writeUInt16LE(type, at + 2);
    tiff.writeUInt32LE(1, at + 4);
    if (type === 3) tiff.writeUInt16LE(value, at + 8);
    else tiff.writeUInt32LE(value, at + 8);
  };
  tiff.write("II", 0, "latin1");
  tiff.writeUInt16LE(0x2a, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(2, 8);
  entry(10, 0x0112, 3, orientation);
  entry(22, 0x8769, 4, 38); // EXIF IFD at 38
  tiff.writeUInt16LE(1, 38);
  entry(40, 0x8825, 4, 38); // GPS IFD pointer back to 38
  const payload = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const segment = Buffer.alloc(4 + payload.length);
  segment.writeUInt16BE(0xffe1, 0);
  segment.writeUInt16BE(payload.length + 2, 2);
  payload.copy(segment, 4);
  return segment;
}

/** Parse a build-mode `?vinext-meta` module (`export default {...};`). */
function parseMeta(code: string) {
  return JSON.parse(code.replace(/^export default /, "").replace(/;\s*$/, ""));
}

/** Unwrap a Vite plugin hook that may use the object-with-filter format */
function unwrapHook(hook: any): Function {
  return typeof hook === "function" ? hook : hook?.handler;
}

/** Extract the vinext:image-imports plugin from the plugin array */
function getImagePlugin(): Plugin & { _dimCache: Map<string, { width: number; height: number }> } {
  const plugins = vinext() as Plugin[];
  const plugin = plugins.find((p) => p.name === "vinext:image-imports");
  if (!plugin) throw new Error("vinext:image-imports plugin not found");
  return plugin as any;
}

// ── resolveId ─────────────────────────────────────────────────
describe("vinext:image-imports — resolveId", () => {
  it("resolves ?vinext-meta suffix to virtual module ID", () => {
    const plugin = getImagePlugin();
    const resolve = unwrapHook(plugin.resolveId);
    const result = resolve.call(plugin, "/abs/path/hero.jpg?vinext-meta", "/some/file.tsx");
    expect(result).toBe("\0vinext-image-meta:/abs/path/hero.jpg");
  });

  it("returns null for non-meta imports", () => {
    const plugin = getImagePlugin();
    const resolve = unwrapHook(plugin.resolveId);
    expect(resolve.call(plugin, "./hero.jpg", "/some/file.tsx")).toBeNull();
    expect(resolve.call(plugin, "react", "/some/file.tsx")).toBeNull();
    expect(resolve.call(plugin, "next/image", "/some/file.tsx")).toBeNull();
  });
});

// ── load ──────────────────────────────────────────────────────
describe("vinext:image-imports — load", () => {
  function createLoadContext(plugin: Plugin) {
    const watched: string[] = [];
    return {
      context: Object.assign(Object.create(plugin), {
        addWatchFile(filePath: string) {
          watched.push(filePath);
        },
        environment: { config: { command: "build" } },
      }),
      watched,
    };
  }

  it("returns dimensions for a PNG file", async () => {
    const plugin = getImagePlugin();
    const load = plugin.load as Function;
    const { context, watched } = createLoadContext(plugin);
    const result = await load.call(context, `\0vinext-image-meta:${PNG_PATH}`);
    expect(watched).toEqual([PNG_PATH]);
    expect(result).toContain("export default");
    const dims = parseMeta(result);
    expect(dims.width).toBe(4);
    expect(dims.height).toBe(3);
  });

  it("returns dimensions for a JPEG file", async () => {
    const plugin = getImagePlugin();
    const load = plugin.load as Function;
    const { context, watched } = createLoadContext(plugin);
    const result = await load.call(context, `\0vinext-image-meta:${JPG_PATH}`);
    expect(watched).toEqual([JPG_PATH]);
    const dims = parseMeta(result);
    expect(dims.width).toBe(8);
    expect(dims.height).toBe(6);
  });

  it("returns 0x0 for non-existent file", async () => {
    const plugin = getImagePlugin();
    const load = plugin.load as Function;
    const { context, watched } = createLoadContext(plugin);
    const result = await load.call(context, "\0vinext-image-meta:/no/such/file.png");
    expect(watched).toEqual(["/no/such/file.png"]);
    const dims = parseMeta(result);
    expect(dims.width).toBe(0);
    expect(dims.height).toBe(0);
  });

  it("returns null for non-image-meta IDs", async () => {
    const plugin = getImagePlugin();
    const load = plugin.load as Function;
    expect(await load.call(plugin, "./hero.jpg")).toBeNull();
    expect(await load.call(plugin, "react")).toBeNull();
  });

  it("caches dimensions on second call", async () => {
    const plugin = getImagePlugin();
    plugin._dimCache.clear();
    const load = plugin.load as Function;
    const { context } = createLoadContext(plugin);
    await load.call(context, `\0vinext-image-meta:${PNG_PATH}`);
    expect(plugin._dimCache.has(PNG_PATH)).toBe(true);
    // Second call uses cache (no way to verify directly, but should not throw)
    const result = await load.call(context, `\0vinext-image-meta:${PNG_PATH}`);
    expect(result).toContain('"width":4');
  });
});

// ── transform ─────────────────────────────────────────────────
describe("vinext:image-imports — transform", () => {
  // Fake file ID in the images directory so path.resolve works
  const fakeId = path.join(IMAGES_DIR, "page.tsx");

  /**
   * The transform's contract is that an `import X from './pic.png'` becomes a
   * hoisted `var X = { src, width, height, ... }` StaticImageData object, with
   * dimensions resolved through a sibling `?vinext-meta` import. The binding is
   * `var` (not `const`) to preserve the hoisting semantics of the import it
   * replaces — see the "#1975" test below. We verify the shape, not the
   * synthesized intermediate variable names.
   */
  function expectImageBinding(code: string, name: string, fileBasename: string) {
    expect(code).not.toMatch(new RegExp(`import\\s+${name}\\s+from`));
    expect(code).toMatch(new RegExp(`var\\s+${name}\\s*=\\s*\\{[^}]*src\\s*:`));
    const urlSpecifier = toSlash(path.join(IMAGES_DIR, fileBasename));
    expect(code).toContain(urlSpecifier + "?vinext-image-url");
    // The meta import specifier uses forward slashes — the transform normalizes
    // the resolved path so generated output is consistent across platforms.
    const metaSpecifier = toSlash(path.join(IMAGES_DIR, fileBasename));
    expect(code).toContain(metaSpecifier + "?vinext-meta");
  }

  it("transforms a PNG import into StaticImageData", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = `import hero from './test-4x3.png';\nconsole.log(hero);`;
    const result = await transform.call(plugin, code, fakeId);
    expect(result).not.toBeNull();
    expectImageBinding(result.code, "hero", "test-4x3.png");
    expect(result.map).toBeDefined();
  });

  it("transforms a JPEG import", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = `import photo from './test-8x6.jpg';`;
    const result = await transform.call(plugin, code, fakeId);
    expect(result).not.toBeNull();
    expectImageBinding(result.code, "photo", "test-8x6.jpg");
  });

  it("transforms multiple image imports in one file", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import hero from './test-4x3.png';`,
      `import photo from './test-8x6.jpg';`,
      `export default function Page() { return null; }`,
    ].join("\n");
    const result = await transform.call(plugin, code, fakeId);
    expect(result).not.toBeNull();
    expectImageBinding(result.code, "hero", "test-4x3.png");
    expectImageBinding(result.code, "photo", "test-8x6.jpg");
  });

  it("returns null for files with no image imports", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = `import React from 'react';\nconst x = 1;`;
    const result = await transform.call(plugin, code, fakeId);
    expect(result).toBeNull();
  });

  it("returns null for node_modules files", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = `import hero from './hero.png';`;
    const result = await transform.call(plugin, code, path.join("node_modules", "pkg", "index.ts"));
    expect(result).toBeNull();
  });

  it("returns null for virtual modules (\\0 prefix)", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = `import hero from './hero.png';`;
    const result = await transform.call(plugin, code, "\0virtual:something");
    expect(result).toBeNull();
  });

  it("returns null for non-script files", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = `import hero from './hero.png';`;
    const result = await transform.call(plugin, code, "/app/styles.css");
    expect(result).toBeNull();
  });

  it("skips imports where the image file does not exist", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = `import ghost from './nonexistent.png';`;
    const result = await transform.call(plugin, code, fakeId);
    // Regex matches but fs.existsSync fails — no changes made
    expect(result).toBeNull();
  });

  it("preserves non-image imports alongside image imports", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import React from 'react';`,
      `import hero from './test-4x3.png';`,
      `import { useState } from 'react';`,
    ].join("\n");
    const result = await transform.call(plugin, code, fakeId);
    expect(result).not.toBeNull();
    // React imports should still be there
    expect(result.code).toContain(`import React from 'react'`);
    expect(result.code).toContain(`import { useState } from 'react'`);
    // Image import should be rewritten as a StaticImageData binding
    expectImageBinding(result.code, "hero", "test-4x3.png");
  });

  it.each([`'./test-4x3.png'`, `"./test-4x3.png"`])("handles import quoted as %s", async (q) => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const result = await transform.call(plugin, `import hero from ${q};`, fakeId);
    expect(result).not.toBeNull();
    expectImageBinding(result.code, "hero", "test-4x3.png");
  });

  // Regression: a regex-based scanner matched `import X from '...img'` text
  // anywhere it appeared, including inside comments — even when a real image
  // existed at that path. This generated `const X = { src: __vinext_img_url_X }`
  // referencing an undefined `__vinext_img_url_X`, crashing SSR (dev + prod 500).
  // The scan must be AST-based and only rewrite real ImportDeclaration nodes.
  it("ignores a commented-out image import (line comment)", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import hero from './test-4x3.png';`,
      `// import ghost from './test-8x6.jpg';`,
      `console.log(hero);`,
    ].join("\n");
    const result = await transform.call(plugin, code, fakeId);
    expect(result).not.toBeNull();
    // The real import is rewritten.
    expectImageBinding(result.code, "hero", "test-4x3.png");
    // The commented-out import must not produce any synthesized variables.
    expect(result.code).not.toContain("__vinext_img_url_ghost");
    expect(result.code).not.toContain("__vinext_img_meta_ghost");
    expect(result.code).not.toMatch(/var\s+ghost\s*=/);
    // The comment is preserved verbatim.
    expect(result.code).toContain(`// import ghost from './test-8x6.jpg';`);
  });

  it("ignores a commented-out image import (block comment)", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import hero from './test-4x3.png';`,
      `/* import ghost from './test-8x6.jpg'; */`,
      `console.log(hero);`,
    ].join("\n");
    const result = await transform.call(plugin, code, fakeId);
    expect(result).not.toBeNull();
    expectImageBinding(result.code, "hero", "test-4x3.png");
    expect(result.code).not.toContain("__vinext_img_url_ghost");
    expect(result.code).not.toMatch(/var\s+ghost\s*=/);
  });

  it("ignores image-import text inside a string literal", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import hero from './test-4x3.png';`,
      `const example = "import ghost from './test-8x6.jpg';";`,
      `console.log(hero, example);`,
    ].join("\n");
    const result = await transform.call(plugin, code, fakeId);
    expect(result).not.toBeNull();
    expectImageBinding(result.code, "hero", "test-4x3.png");
    expect(result.code).not.toContain("__vinext_img_url_ghost");
    expect(result.code).not.toMatch(/var\s+ghost\s*=/);
  });

  it("does not transform named or namespace image imports", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    // These are not the `import X from '...'` default form, so they're left as-is.
    const code = [
      `import * as ns from './test-4x3.png';`,
      `import { foo } from './test-8x6.jpg';`,
    ].join("\n");
    const result = await transform.call(plugin, code, fakeId);
    expect(result).toBeNull();
  });

  // Regression: the plugin runs with `enforce: "pre"`, so the handler sees RAW
  // source containing JSX and TS type annotations. `parseAst` defaults to plain
  // JS and throws on that syntax; if the handler swallows the error and returns
  // null, image imports in every real component silently skip transformation
  // (hero.src/width/height become undefined). These cases use real TSX/TS
  // syntax that plain-JS parsing would reject.
  it("transforms an image import in a TSX component (JSX in body)", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import Image from 'next/image';`,
      `import hero from './test-4x3.png';`,
      `export default function Home() {`,
      `  return <Image src={hero} alt="hero" width={100} height={100} />;`,
      `}`,
    ].join("\n");
    const result = await transform.call(plugin, code, fakeId);
    expect(result).not.toBeNull();
    expectImageBinding(result.code, "hero", "test-4x3.png");
    // JSX is left intact for the downstream JSX transform.
    expect(result.code).toContain(`<Image src={hero}`);
  });

  it("transforms an image import in a typed .ts file (type annotations)", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import hero from './test-4x3.png';`,
      `const count: number = 1;`,
      `function load(arg: string): void { console.log(arg, count); }`,
      `console.log(hero);`,
    ].join("\n");
    const result = await transform.call(plugin, code, path.join(IMAGES_DIR, "page.ts"));
    expect(result).not.toBeNull();
    expectImageBinding(result.code, "hero", "test-4x3.png");
    // Type annotations are preserved for the downstream TS transform.
    expect(result.code).toContain(`const count: number = 1;`);
  });

  // Regression: parsing a plain `.ts` file as `tsx` throws on TS-only syntax
  // because `<T>` is read as the start of a JSX element. The handler swallows
  // parse errors and returns null, which would silently skip the image
  // transform (hero.src/width/height become undefined). `.ts` must parse as
  // `ts`, not `tsx`.
  it("transforms an image import in a .ts file using an angle-bracket cast", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import hero from './test-4x3.png';`,
      `const value: unknown = hero;`,
      `const widened = <{ src: string }>value;`,
      `console.log(widened.src);`,
    ].join("\n");
    const result = await transform.call(plugin, code, path.join(IMAGES_DIR, "cast.ts"));
    expect(result).not.toBeNull();
    expectImageBinding(result.code, "hero", "test-4x3.png");
  });

  it("transforms an image import in a .ts file using a non-comma generic arrow", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import hero from './test-4x3.png';`,
      `const identity = <T>(x: T): T => x;`,
      `console.log(identity(hero));`,
    ].join("\n");
    const result = await transform.call(plugin, code, path.join(IMAGES_DIR, "arrow.ts"));
    expect(result).not.toBeNull();
    expectImageBinding(result.code, "hero", "test-4x3.png");
  });

  // Regression (#1975): the synthesized binding must be a hoisted `var`, not a
  // block-scoped `const`. `import X from './a.png'` is a module-scoped binding
  // initialized before module-body execution; replacing it with `const X` puts X
  // in a temporal dead zone until its textual line, so any reference that runs
  // earlier — a hoisted function called above the import, or circular-import
  // re-entry — throws `Cannot access 'X' before initialization`. `var` hoists and
  // has no TDZ, so the forward reference reads `undefined` instead of throwing,
  // matching the hoisting semantics of the import it replaces.
  it("emits a hoisted `var` binding so forward references don't hit the TDZ (#1975)", async () => {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `getHero();`, // top-level call BEFORE the import's textual position
      `function getHero() {`,
      `  return hero;`, // hoisted fn closing over the image binding
      `}`,
      `import hero from './test-4x3.png';`,
    ].join("\n");
    const result = await transform.call(plugin, code, fakeId);
    expect(result).not.toBeNull();

    // Output level: the binding is hoisted (`var`), never `const`/`let`.
    expect(result.code).toMatch(/var\s+hero\s*=/);
    expect(result.code).not.toMatch(/(?:const|let)\s+hero\s*=/);

    // Behavioral level: execute the rewritten module with the synthesized image
    // imports stubbed (matched by their ?vinext-* source suffix, not by internal
    // variable names) and confirm the forward reference no longer throws. Under
    // the old `const` output this throws "Cannot access 'hero' before
    // initialization"; under `var`, getHero() returns undefined and nothing throws.
    const exec = result.code.replace(
      /import\s+(\w+)\s+from\s+['"][^'"]*\?vinext-(image-url|meta)['"]\s*;/g,
      (_m: string, name: string, kind: string) =>
        kind === "meta"
          ? `const ${name} = { width: 4, height: 3 };`
          : `const ${name} = "stub-url";`,
    );
    expect(() => vm.runInNewContext(exec)).not.toThrow();
  });
});

// ── blur placeholder ──────────────────────────────────────────
// Next.js gives a statically imported JPEG, PNG, WebP or AVIF a blurDataURL
// (with blurWidth/blurHeight) so `<Image src={img} placeholder="blur" />` works
// without a hand-written data URL: an 8px image at q=70 inlined as a data URL
// in builds, and a `/_next/image` URL in dev. Animated images get none.
// packages/next/src/build/webpack/loaders/next-image-loader/blur.ts
describe("vinext:image-imports — blur placeholder", () => {
  const REPO_ROOT = path.resolve(import.meta.dirname, "..");

  function loadMeta(imagePath: string, command: "build" | "serve") {
    const plugin = getImagePlugin();
    plugin._dimCache.clear();
    const warnings: string[] = [];
    const context = Object.assign(Object.create(plugin), {
      addWatchFile() {},
      warn(message: string) {
        warnings.push(message);
      },
      environment: { config: { command } },
    });
    return (plugin.load as Function)
      .call(context, `\0vinext-image-meta:${imagePath}`)
      .then((code: string) => ({ code, warnings }));
  }

  it("inlines an 8px data URL for a JPEG in a build", async () => {
    const { code, warnings } = await loadMeta(JPG_PATH, "build");
    const meta = parseMeta(code);
    expect(meta.width).toBe(8);
    expect(meta.height).toBe(6);
    expect(meta.blurDataURL).toMatch(/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/);
    expect(meta.blurWidth).toBe(8);
    expect(meta.blurHeight).toBe(6);
    expect(warnings).toEqual([]);
  });

  it("keeps the PNG format and shrinks the longest side to 8px", async () => {
    const meta = parseMeta((await loadMeta(PNG_PATH, "build")).code);
    expect(meta.blurDataURL).toMatch(/^data:image\/png;base64,/);
    // 4x3 scaled so its largest side is 8px.
    expect(meta.blurWidth).toBe(8);
    expect(meta.blurHeight).toBe(6);
  });

  it("gives an animated WebP no blur data", async () => {
    const meta = parseMeta((await loadMeta(ANIMATED_WEBP_PATH, "build")).code);
    expect(meta.blurDataURL).toBeUndefined();
    expect(meta.blurWidth).toBe(0);
    expect(meta.blurHeight).toBe(0);
  });

  it("points at the /_next/image endpoint in dev instead of generating the image", async () => {
    const { code } = await loadMeta(JPG_PATH, "serve");
    const imageUrlImport = `import src from ${JSON.stringify(toSlash(JPG_PATH) + "?vinext-image-url")};`;
    expect(code).toContain(imageUrlImport);
    const meta = vm.runInNewContext(
      code
        .replace(imageUrlImport, `const src = "/images/test-8x6.jpg";`)
        .replace("export default", "const meta =") + "\nmeta;",
      { URLSearchParams },
    );
    expect(meta).toEqual({
      width: 8,
      height: 6,
      blurWidth: 8,
      blurHeight: 6,
      blurDataURL: "/_next/image?url=%2Fimages%2Ftest-8x6.jpg&w=8&q=70",
    });
  });

  // Vite serves an image outside its root as `/@fs/...` and one in
  // node_modules as `/node_modules/...`, which the dev `/_next/image` endpoint
  // refuses to redirect to, so such an image gets no blur URL.
  // With Vite's `server.origin` set, the image URL is absolute, and the dev
  // endpoint takes only root-relative URLs.
  it.each([
    "/@fs/outside/test-8x6.jpg",
    "/node_modules/pkg/test-8x6.jpg",
    "http://localhost:5173/images/test-8x6.jpg",
  ])("leaves the blur URL out in dev for %s, which the dev endpoint rejects", async (devUrl) => {
    const { code } = await loadMeta(JPG_PATH, "serve");
    const imageUrlImport = `import src from ${JSON.stringify(toSlash(JPG_PATH) + "?vinext-image-url")};`;
    const meta = vm.runInNewContext(
      code
        .replace(imageUrlImport, `const src = ${JSON.stringify(devUrl)};`)
        .replace("export default", "const meta =") + "\nmeta;",
      { URLSearchParams },
    );
    expect(meta.blurDataURL).toBeUndefined();
    expect(meta.blurWidth).toBe(8);
    expect(meta.blurHeight).toBe(6);
  });

  /** Transform `import hero from "./test-8x6.jpg"` and evaluate it with the given meta module. */
  async function transformedImport(meta: Record<string, unknown>) {
    const plugin = getImagePlugin();
    const transform = unwrapHook(plugin.transform);
    const code = `import hero from "./test-8x6.jpg";\nexport default hero;`;
    const result = await transform.call(plugin, code, path.join(IMAGES_DIR, "page.tsx"));
    expect(result).not.toBeNull();
    const exec = result.code
      .replace(
        /import\s+(\w+)\s+from\s+['"][^'"]*\?vinext-(image-url|meta)['"]\s*;/g,
        (_m: string, name: string, kind: string) =>
          kind === "meta"
            ? `const ${name} = ${JSON.stringify(meta)};`
            : `const ${name} = "/hero.jpg";`,
      )
      .replace("export default hero;", "hero;");
    return vm.runInNewContext(exec);
  }

  it("passes blurDataURL, blurWidth and blurHeight through to the StaticImageData object", async () => {
    const image = await transformedImport({
      width: 8,
      height: 6,
      blurDataURL: "data:image/jpeg;base64,AA==",
      blurWidth: 8,
      blurHeight: 6,
    });
    expect(image).toEqual({
      src: "/hero.jpg",
      width: 8,
      height: 6,
      blurDataURL: "data:image/jpeg;base64,AA==",
      blurWidth: 8,
      blurHeight: 6,
    });
  });

  // Next.js's loader emits JSON, so an animated or unsupported image's object
  // has no blurDataURL key, not one set to undefined.
  it("leaves the blurDataURL key out of an image without blur data", async () => {
    const image = await transformedImport({ width: 8, height: 6, blurWidth: 0, blurHeight: 0 });
    expect(Object.keys(image)).toEqual(["src", "width", "height", "blurWidth", "blurHeight"]);
    expect(Object.hasOwn(image, "blurDataURL")).toBe(false);
  });

  // Ported from Next.js: test/unit/next-image-loader/get-blur-image.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/unit/next-image-loader/get-blur-image.test.ts
  describe("getBlurImage", () => {
    const options = { isDev: false, loadSharp: () => loadAppSharp(REPO_ROOT) };

    it("should return image for jpg", async () => {
      const buffer = fs.readFileSync(JPG_PATH);
      const result = await getBlurImage(buffer, "jpeg", { width: 8, height: 6 }, options);
      expect(typeof result).toBe("object");
      expect(typeof result.dataURL).toBe("string");
    });

    it("should return undefined for animated webp", async () => {
      const buffer = fs.readFileSync(ANIMATED_WEBP_PATH);
      const result = await getBlurImage(buffer, "webp", { width: 400, height: 400 }, options);
      expect(typeof result).toBe("object");
      expect(result.dataURL).toBeUndefined();
    });

    // Next.js's optimizeImage sanitizes a copy of the buffer before sharp,
    // so an EXIF sub-IFD cycle can't stall libexif (sharp.ts, sanitizeExif).
    it("hands sharp a copy without EXIF sub-IFD pointers, keeping orientation", async () => {
      const jpeg = fs.readFileSync(JPG_PATH);
      const content = Buffer.concat([jpeg.subarray(0, 2), exifApp1WithCycle(6), jpeg.subarray(2)]);
      const original = Buffer.from(content);
      let received: Buffer | undefined;
      const realSharp = await loadAppSharp(REPO_ROOT);
      if (!realSharp) throw new Error("sharp should be installed for the tests");
      const result = await getBlurImage(
        content,
        "jpeg",
        { width: 8, height: 6 },
        {
          isDev: false,
          loadSharp: async () => (input: Buffer) => {
            received = input;
            return realSharp(input);
          },
        },
      );
      expect(result.dataURL).toMatch(/^data:image\/jpeg;base64,/);
      expect(content).toEqual(original);
      expect(received).toBeDefined();
      expect(received).not.toBe(content);
      const tiffAt = received!.indexOf("Exif\0\0") + 6;
      const tiff = received!.subarray(tiffAt);
      const ifd0 = tiff.readUInt32LE(4);
      expect(tiff.readUInt16LE(ifd0)).toBe(1);
      expect(tiff.readUInt16LE(ifd0 + 2)).toBe(0x0112);
      expect(tiff.readUInt16LE(ifd0 + 10)).toBe(6);
      // Neither sub-IFD pointer tag survives anywhere in the block.
      const exifEnd = tiffAt + 56;
      const block = received!.subarray(tiffAt, exifEnd);
      expect(block.includes(Buffer.from([0x69, 0x87]))).toBe(false);
      expect(block.includes(Buffer.from([0x25, 0x88]))).toBe(false);
    });

    // Next.js's getSharp blocks every libvips loader but those of the formats
    // it decodes, so a TIFF named `.jpg` never reaches the TIFF decoder.
    it("refuses bytes in a format Next.js doesn't decode, whatever the extension", async () => {
      const tiff = fs.readFileSync(TIFF_PATH);
      await expect(getBlurImage(tiff, "jpeg", { width: 8, height: 6 }, options)).rejects.toThrow(
        "unsupported image format",
      );
    });

    // Canary's is-animated: an AVIF whose ftyp brands include `avis` is
    // animated, and a WebP is animated only when its VP8X flag says so.
    it("gives an animated AVIF no blur, and a still WebP with ANIM bytes one", async () => {
      const devOptions = { isDev: true, loadSharp: async () => null };
      const ftyp = "\0\0\0\x18ftypavis\0\0\0\0avifmif1";
      const animatedAvif = Buffer.from(ftyp, "latin1");
      expect(await getBlurImage(animatedAvif, "avif", { width: 8, height: 6 }, devOptions)).toEqual(
        { width: 0, height: 0 },
      );
      const stillAvif = Buffer.from(ftyp.replace("avis", "avif"), "latin1");
      expect(await getBlurImage(stillAvif, "avif", { width: 8, height: 6 }, devOptions)).toEqual({
        width: 8,
        height: 6,
      });
      // RIFF, size, WEBP, then a VP8X chunk without the animation flag and an EXIF chunk holding "ANIM".
      const stillWebp = Buffer.from(
        "RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0\0\0\0\0\0\0EXIF\x04\0\0\0ANIM",
        "latin1",
      );
      expect(await getBlurImage(stillWebp, "webp", { width: 8, height: 6 }, devOptions)).toEqual({
        width: 8,
        height: 6,
      });
    });

    it("reports a missing sharp in a build and leaves the data URL out", async () => {
      const buffer = fs.readFileSync(JPG_PATH);
      const result = await getBlurImage(
        buffer,
        "jpeg",
        { width: 8, height: 6 },
        { isDev: false, loadSharp: async () => null },
      );
      expect(result).toEqual({ width: 8, height: 6, missingSharp: true });
    });
  });
});
