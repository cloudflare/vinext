import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { carryOgWasmIntoRebundledOutput } from "../packages/vinext/src/plugins/og-assets.js";
import { resolveHarfbuzzWasmPath } from "../packages/vinext/src/plugins/og-harfbuzz.js";

// cloudflare/vinext#3691: Nitro bundles the RSC/SSR service output again into
// .output/server. The Node disk-read references of @vercel/og's WASM survive
// as text, relative to the service chunk they came from, and the files
// vinext:og-assets placed beside those chunks stayed behind, so ImageResponse
// failed with ENOENT for hb.wasm.

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeServiceOutput(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-og-nitro-"));
  tempDirs.push(dir);
  const rsc = path.join(dir, "vite/services/rsc");
  fs.mkdirSync(path.join(rsc, "_next/static/media"), { recursive: true });
  fs.writeFileSync(path.join(rsc, "hb.wasm"), "hb-bytes");
  fs.writeFileSync(path.join(rsc, "_next/static/media/resvg.0123abcd.wasm"), "resvg-bytes");
  fs.writeFileSync(path.join(rsc, "_next/static/og-chunk.js"), "");
  return rsc;
}

describe("carryOgWasmIntoRebundledOutput", () => {
  it("emits each referenced OG WASM file beside the final chunk and points the reference at it", () => {
    const rsc = makeServiceOutput();
    const emitted = new Map<string, string>();
    const chunk = {
      type: "chunk",
      fileName: "_ssr/rsc.mjs",
      moduleIds: [path.join(rsc, "index.js"), path.join(rsc, "_next/static/og-chunk.js")],
      code: [
        'readFileSync(new URL("../../hb.wasm", import.meta.url));',
        "readFile(new URL('./media/resvg.0123abcd.wasm',import.meta.url));",
        'new URL("./font.ttf", import.meta.url);',
      ].join("\n"),
    };

    carryOgWasmIntoRebundledOutput({ "_ssr/rsc.mjs": chunk }, (fileName, source) =>
      emitted.set(fileName, Buffer.from(source).toString()),
    );

    expect(Object.fromEntries(emitted)).toEqual({
      "_ssr/hb.wasm": "hb-bytes",
      "_ssr/resvg.0123abcd.wasm": "resvg-bytes",
    });
    expect(chunk.code).toContain('new URL("./hb.wasm", import.meta.url)');
    expect(chunk.code).toContain("new URL('./resvg.0123abcd.wasm', import.meta.url)");
    // Not an OG WASM reference.
    expect(chunk.code).toContain('new URL("./font.ttf", import.meta.url)');
  });

  it("emits a file once for chunks in the same directory, at the output root too", () => {
    const rsc = makeServiceOutput();
    const emitted: string[] = [];
    const code = 'new URL("../../hb.wasm", import.meta.url)';
    const moduleIds = [path.join(rsc, "_next/static/og-chunk.js")];

    carryOgWasmIntoRebundledOutput(
      {
        "index.mjs": { type: "chunk", fileName: "index.mjs", moduleIds, code },
        "other.mjs": { type: "chunk", fileName: "other.mjs", moduleIds, code },
      },
      (fileName) => emitted.push(fileName),
    );

    expect(emitted).toEqual(["hb.wasm"]);
  });

  // With @vercel/og bundled by the host itself, vinext:og-harfbuzz points the
  // loader beside @vercel/og's dist, where the package ships no hb.wasm.
  it("uses the harfbuzzjs binary for a reference from @vercel/og's own dist", () => {
    const ogEntry = createRequire(
      path.resolve(import.meta.dirname, "../packages/vinext/package.json"),
    ).resolve("@vercel/og");
    const emitted = new Map<string, Uint8Array>();
    const chunk = {
      type: "chunk",
      fileName: "index.mjs",
      moduleIds: [ogEntry],
      code: 'new URL("./hb.wasm", import.meta.url)',
    };

    carryOgWasmIntoRebundledOutput({ "index.mjs": chunk }, (fileName, source) =>
      emitted.set(fileName, source),
    );

    expect([...emitted.keys()]).toEqual(["hb.wasm"]);
    expect(Buffer.from(emitted.get("hb.wasm")!)).toEqual(
      fs.readFileSync(resolveHarfbuzzWasmPath(ogEntry)),
    );
  });

  it("leaves a reference whose file can't be found", () => {
    const emitted: string[] = [];
    const chunk = {
      type: "chunk",
      fileName: "index.mjs",
      moduleIds: ["\0virtual:entry"],
      code: 'new URL("./resvg.wasm", import.meta.url)',
    };

    carryOgWasmIntoRebundledOutput({ "index.mjs": chunk }, (fileName) => emitted.push(fileName));

    expect(emitted).toEqual([]);
    expect(chunk.code).toBe('new URL("./resvg.wasm", import.meta.url)');
  });
});
