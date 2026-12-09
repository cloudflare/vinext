/**
 * vinext OG image asset plugins
 *
 * Exports two Vite plugins:
 *
 * `createOgInlineFetchAssetsPlugin` — vinext:og-inline-fetch-assets
 *   Some bundled libraries (notably @vercel/og) load assets at module init
 *   time with the pattern:
 *
 *     fetch(new URL("./some-font.ttf", import.meta.url)).then(res => res.arrayBuffer())
 *     fetch(new URL("../../../assets/font.ttf", import.meta.url)).then(res => res.arrayBuffer())
 *
 *   Both ./-relative and ../-relative paths are handled (the latter appears in
 *   Next.js test fixtures like og-routes-custom-font and metadata-font where the
 *   font file lives in a project-root assets/ directory).
 *
 *   This works in browser and standard Node.js because import.meta.url is a
 *   real file:// URL. In Cloudflare Workers (both wrangler dev and production),
 *   however, import.meta.url is the string "worker" — not a URL — so
 *   new URL(...) throws "TypeError: Invalid URL string" and the Worker fails to
 *   start. Additionally, Node.js's built-in fetch() does not support file://
 *   URLs, so even on Node.js the pattern must be inlined at build time.
 *
 *   Fix: at Vite transform time, find every such pattern, resolve the referenced
 *   file relative to the module's actual path on disk (available as `id`), read
 *   it, and replace the entire fetch(new URL(...)) expression with an inline
 *   base64 IIFE that resolves synchronously. This eliminates the runtime fetch
 *   entirely and works in all environments (workerd, Node.js, browser).
 *
 *   Note: WASM files imported via `import ... from "./foo.wasm?module"` are
 *   handled by the bundler/Vite directly and do not need this treatment. Only
 *   assets that are runtime-fetched (not statically imported) need inlining.
 *
 * `createOgAssetsPlugin` — vinext:og-assets
 *   Guarantees @vercel/og's binary WASM modules ship in the RSC and SSR output,
 *   with every loader strategy resolving to the emitted or copied file.
 *   The `import("./x.wasm?module")` path makes the bundler emit a
 *   hashed asset (used by workerd); the og-font-patch transform also injects a
 *   `new URL("./x.wasm", import.meta.url)` disk-read fallback (used by Node.js).
 *   When the bundler already emitted the asset, this plugin rewrites the fallback
 *   reference to point at it (dedup); otherwise it copies a single root copy from
 *   @vercel/og's dist. The decision keys off whether the bundler emitted the
 *   asset, never the deploy target.
 */

import type { Plugin } from "vite";
import path from "pathslash";
import fs from "node:fs";
import { createRequire } from "node:module";
import MagicString from "magic-string";
import { resolveHarfbuzzWasmPath } from "./og-harfbuzz.js";
import { OgAssetOwnership } from "./og-asset-ownership.js";
import {
  magicStringTransformResult,
  omitUnusedBuildSourcemap,
  type MagicStringTransformResult,
} from "./transform-result.js";
import {
  applySourceEdits,
  sourcemapThroughEdits,
  type ChunkSourceMap,
  type SourceEdit,
} from "../utils/sourcemap-edits.js";

// ── Plugin factories ──────────────────────────────────────────────────────────

/**
 * Create the `vinext:og-inline-fetch-assets` Vite plugin.
 *
 * Inlines binary assets that are runtime-fetched via
 * `fetch(new URL("./asset", import.meta.url))` or read via
 * `readFileSync(fileURLToPath(new URL("./asset", import.meta.url)))`.
 * Both patterns are rewritten to inline base64 literals so the code works
 * correctly inside Cloudflare Workers where `import.meta.url` is not a
 * valid file URL.
 */
export function createOgInlineFetchAssetsPlugin(): Plugin {
  // Build-only cache to avoid repeated file reads during a single production
  // build. Dev mode skips the cache so asset edits are picked up without
  // restarting the Vite server.
  const cache = new Map<string, string>(); // absPath -> base64
  // Build-only results by module id. Every server and client environment of a
  // build transforms the same @vercel/og bundle (megabytes, with a font inlined
  // into it), and its high-resolution sourcemap is the bulk of the cost; one
  // result serves them all, its lazy map generated once. A hit needs the same
  // source, the same module boundary and unchanged inlined files (`vite build
  // --watch` rebuilds), so the result is the one a fresh transform returns.
  // Unlike `cache`, it survives buildStart, which runs once per environment.
  const results = new Map<string, CachedInlineResult>();
  const ownership = new OgAssetOwnership();
  // Narrowed to the requests the ownership can track in configResolved, once
  // the aliases are known; until then, every request.
  const resolveIdFilter: { id: RegExp[] } = { id: [/[\s\S]/] };
  let isBuild = false;

  return {
    name: "vinext:og-inline-fetch-assets",
    enforce: "pre",

    configResolved(config) {
      isBuild = config.command === "build";
      ownership.configure(config.root, config.resolve.alias);
      // Set before Vite resolves the environment plugins, and read as each
      // build starts.
      resolveIdFilter.id = ownership.trackedImportFilter();
    },

    buildStart() {
      if (isBuild) {
        cache.clear();
      }
      ownership.reset();
    },

    resolveId: {
      filter: resolveIdFilter,
      async handler(source, importer, options) {
        if (!ownership.shouldTrackImport(source)) return null;

        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
        if (resolved !== null && !resolved.external) {
          await ownership.recordResolvedImport(source, resolved.id);
        }
        // Reuse the full result instead of running the remaining resolvers again,
        // except for require() calls: Vite's dev `this.resolve()` drops
        // `options.kind`, so the nested result can carry a dependency's `import`
        // export where the outer pass would pick its `require` export.
        return options.kind === "require-call" ? null : resolved;
      },
    },

    transform: {
      filter: { code: "import.meta.url" },
      async handler(code, id) {
        // Fast path: only the two call shapes below are rewritten, so a module
        // that names import.meta.url without either needs no module boundary
        // (a realpath and package.json walk) and no scan.
        if (!mayInlineFetchedAsset(code)) return null;
        const useCache = isBuild;
        const boundary = await ownership.resolveModuleBoundary(id);
        if (boundary === null) return null;
        const { assetRoot, moduleDir } = boundary;

        if (useCache) {
          const hit = results.get(id);
          if (
            hit !== undefined &&
            hit.code === code &&
            hit.assetRoot === assetRoot &&
            hit.moduleDir === moduleDir &&
            (await assetsUnchanged(hit.assets))
          ) {
            return omitUnusedBuildSourcemap(this.environment, hit.result);
          }
        }

        const s = new MagicString(code);
        let didReplace = false;
        // The files inlined, with their size and mtime, for the result cache;
        // null once a read failed, which keeps that result out of it.
        let assets: AssetStamp[] | null = [];

        // Read a file from disk and return its base64 encoding, using the build
        // cache when enabled. Returns null on any read error so callers can skip
        // the match (e.g. file not present on disk for the active environment).
        const readAsBase64 = async (absPath: string): Promise<string | null> => {
          const realPath = await ownership.resolveContainedAsset(assetRoot, absPath);
          if (realPath === null) {
            assets = null;
            return null;
          }
          const stamp = useCache ? await statAsset(realPath) : null;
          if (useCache && stamp === null) {
            assets = null;
            return null;
          }
          if (stamp !== null) assets?.push(stamp);

          const cached = useCache ? cache.get(realPath) : undefined;
          if (cached !== undefined) return cached;
          try {
            const buf = await fs.promises.readFile(realPath);
            const b64 = buf.toString("base64");
            if (useCache) cache.set(realPath, b64);
            return b64;
          } catch {
            assets = null;
            return null;
          }
        };

        // Pattern 1 — edge build: fetch(new URL("./file", import.meta.url)).then((res) => res.arrayBuffer())
        // Supports both ./-relative and ../-relative paths (e.g. "../../../assets/font.ttf").
        // The regex is deliberately tolerant of how formatters (Prettier
        // `trailingComma: "all"`, oxfmt) rewrite the `.then(...)` callback when the call
        // is wrapped across multiple lines, since formatted source that fails to match is
        // left as a runtime fetch (which throws "Invalid URL" on Workers, where
        // import.meta.url is "worker"):
        //   - `,?` before each close paren tolerates a trailing comma, e.g.
        //       .then((res) =>
        //         res.arrayBuffer(),
        //       )
        //   - `;?` before the block-body `}` tolerates a terminating semicolon, e.g.
        //       .then((res) => {
        //         return res.arrayBuffer();
        //       })
        // Replace with an inline IIFE that decodes the asset as base64 and returns Promise<ArrayBuffer>.
        if (code.includes("fetch(")) {
          const fetchPattern =
            /fetch\(\s*new URL\(\s*(["'])(\.[^"']+)\1\s*,\s*import\.meta\.url\s*\)\s*\)(?:\.then\(\s*(?:function\s*\([^)]*\)|\([^)]*\)\s*=>)\s*\{?\s*return\s+[^.]+\.arrayBuffer\(\)\s*;?\s*\}?\s*,?\s*\)|\.then\(\s*\([^)]*\)\s*=>\s*[^.]+\.arrayBuffer\(\)\s*,?\s*\))/g;

          for (const match of code.matchAll(fetchPattern)) {
            const fullMatch = match[0];
            const relPath = match[2]; // e.g. "./noto-sans-v27-latin-regular.ttf"
            const absPath = path.resolve(moduleDir, relPath);

            const fileBase64 = await readAsBase64(absPath);
            if (fileBase64 === null) continue; // may be a runtime-only asset

            // Replace fetch(...).then(...) with an inline IIFE that returns Promise<ArrayBuffer>.
            const inlined = [
              `(function(){`,
              `var b=${JSON.stringify(fileBase64)};`,
              `var r=atob(b);`,
              `var a=new Uint8Array(r.length);`,
              `for(var i=0;i<r.length;i++)a[i]=r.charCodeAt(i);`,
              `return Promise.resolve(a.buffer);`,
              `})()`,
            ].join("");

            s.overwrite(match.index, match.index + fullMatch.length, inlined);
            didReplace = true;
          }
        }

        // Pattern 2 — node build: readFileSync(fileURLToPath(new URL("./file", import.meta.url)))
        // Supports both ./-relative and ../-relative paths (e.g. "../../../assets/font.ttf").
        // Replace with Buffer.from("<base64>", "base64"), which returns a Buffer (compatible with
        // both font data passed to satori and WASM bytes passed to initWasm).
        if (code.includes("readFileSync(")) {
          for (const match of matchReadFileSyncAssetUrls(code)) {
            const absPath = path.resolve(moduleDir, match.relPath);

            const fileBase64 = await readAsBase64(absPath);
            if (fileBase64 === null) continue;

            // Replace readFileSync(...) with Buffer.from("<base64>", "base64").
            // Buffer is always available in Node.js and in the vinext SSR/RSC environments.
            const inlined = `Buffer.from(${JSON.stringify(fileBase64)},"base64")`;

            s.overwrite(match.start, match.end, inlined);
            didReplace = true;
          }
        }

        const result = didReplace ? magicStringTransformResult(s) : null;
        if (useCache && assets !== null) {
          results.set(id, { code, assetRoot, moduleDir, assets, result });
        }
        return omitUnusedBuildSourcemap(this.environment, result);
      },
    },
  } satisfies Plugin;
}

type AssetStamp = { path: string; size: number; mtimeMs: number };

type CachedInlineResult = {
  code: string;
  assetRoot: string;
  moduleDir: string;
  assets: AssetStamp[];
  // `ReturnType` of the generic factory infers its map as `unknown`.
  result: MagicStringTransformResult | null;
};

/**
 * Whether `code` can hold one of the calls vinext:og-inline-fetch-assets
 * rewrites: both name `new URL(` and either `fetch(` or `readFileSync(`.
 */
export function mayInlineFetchedAsset(code: string): boolean {
  return code.includes("new URL(") && (code.includes("fetch(") || code.includes("readFileSync("));
}

async function statAsset(realPath: string): Promise<AssetStamp | null> {
  try {
    const stat = await fs.promises.stat(realPath);
    return { path: realPath, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

async function assetsUnchanged(assets: readonly AssetStamp[]): Promise<boolean> {
  for (const asset of assets) {
    const current = await statAsset(asset.path);
    if (current === null || current.size !== asset.size || current.mtimeMs !== asset.mtimeMs) {
      return false;
    }
  }
  return true;
}

// Everything after the identifier in
// `fs.readFileSync(fileURLToPath(new URL("./file", import.meta.url)))`. Sticky, so
// it only matches at the `.readFileSync(` occurrence it is positioned on.
const READ_FILE_SYNC_ASSET_URL_TAIL_RE =
  /\.readFileSync\(\s*(?:[a-zA-Z_$][a-zA-Z0-9_$]*\.)?fileURLToPath\(\s*new URL\(\s*(["'])(\.[^"']+)\1\s*,\s*import\.meta\.url\s*\)\s*\)\s*\)/y;

type ReadFileSyncAssetUrlMatch = {
  start: number;
  end: number;
  relPath: string; // e.g. "./noto-sans-v27-latin-regular.ttf"
};

/**
 * Find every `<identifier>.readFileSync(fileURLToPath(new URL("./file", import.meta.url)))`
 * call in `code`.
 *
 * Returns the same matches, in the same order, as `code.matchAll()` with
 * `/[a-zA-Z_$][a-zA-Z0-9_$]*` followed by `READ_FILE_SYNC_ASSET_URL_TAIL_RE` as a
 * global regex. That regex retries the identifier prefix at every identifier
 * character of the module, which is slow on large bundles such as typescript.js.
 * A match's identifier always ends right at a `.readFileSync(` occurrence, so
 * candidates are found with `indexOf` and the identifier is recovered by
 * scanning backwards.
 */
export function matchReadFileSyncAssetUrls(code: string): ReadFileSyncAssetUrlMatch[] {
  const matches: ReadFileSyncAssetUrlMatch[] = [];
  // Like a global regex, a match never starts inside the previous one.
  let searchFrom = 0;
  let dot = code.indexOf(".readFileSync(");
  while (dot !== -1) {
    let start = dot;
    while (start > searchFrom && isAsciiIdentifierPart(code.charCodeAt(start - 1))) start--;
    // Leading digits cannot start an identifier.
    while (start < dot && !isAsciiIdentifierStart(code.charCodeAt(start))) start++;
    if (start < dot) {
      READ_FILE_SYNC_ASSET_URL_TAIL_RE.lastIndex = dot;
      const tail = READ_FILE_SYNC_ASSET_URL_TAIL_RE.exec(code);
      if (tail !== null) {
        const end = dot + tail[0].length;
        matches.push({ start, end, relPath: tail[2] });
        searchFrom = end;
      }
    }
    dot = code.indexOf(".readFileSync(", Math.max(dot + 1, searchFrom));
  }
  return matches;
}

function isAsciiIdentifierStart(charCode: number): boolean {
  return (
    (charCode >= 97 && charCode <= 122) || // a-z
    (charCode >= 65 && charCode <= 90) || // A-Z
    charCode === 95 || // _
    charCode === 36 // $
  );
}

function isAsciiIdentifierPart(charCode: number): boolean {
  return isAsciiIdentifierStart(charCode) || (charCode >= 48 && charCode <= 57); // 0-9
}

// @vercel/og WASM assets that need a single physical copy in the output.
// Workerd imports these as compiled modules; Node reads them from disk. The
// vinext OG transforms inject the fallback URLs where needed.
const OG_WASM_ASSETS = ["resvg.wasm", "yoga.wasm", "hb.wasm"] as const;

/**
 * Find an emitted WASM asset in the output bundle whose name corresponds to the
 * given base file (e.g. base `resvg.wasm` matches the emitted `resvg-HASH.wasm`).
 *
 * The bundler emits the `import("./resvg.wasm?module")` dynamic import as a
 * hashed asset. When it exists, both loader strategies can point at the same
 * physical file — no second copy needed.
 *
 * @returns the emitted asset's `fileName` (relative to outDir), or null.
 */
function findEmittedWasmAsset(
  bundle: Record<string, { type: string; fileName: string; source?: string | Uint8Array }>,
  baseName: string,
  expectedSource?: Uint8Array,
): string | null {
  const stem = baseName.replace(/\.wasm$/, "");
  // Matches `resvg.wasm`, Vite's default `resvg-<hash>.wasm`, or the
  // Next-shaped `media/resvg.<hash8>.wasm` basename used by RSC builds.
  const re = new RegExp(`^${stem}(?:[-.][\\w-]+)?\\.wasm$`);
  for (const output of Object.values(bundle)) {
    if (output.type !== "asset") continue;
    if (!re.test(path.basename(output.fileName))) continue;
    if (expectedSource && !isSameBytes(output.source, expectedSource)) continue;
    return output.fileName;
  }
  return null;
}

function isSameBytes(source: string | Uint8Array | undefined, expected: Uint8Array): boolean {
  return source instanceof Uint8Array && Buffer.from(source).equals(expected);
}

/**
 * Build the regex that matches the Node.js fallback reference
 * `new URL("./<base>", import.meta.url)` for a given WASM base name.
 *
 * Handles all three quote styles ("'`) because the minifier may rewrite the
 * string literal (commonly to a template literal) by the time the chunk code
 * is available in generateBundle.
 */
function fallbackUrlRegex(baseName: string): RegExp {
  const escaped = baseName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    String.raw`new URL\(\s*(["'\`])\.\/${escaped}\1\s*,\s*import\.meta\.url\s*\)`,
    "g",
  );
}

/**
 * Copy a single root copy of each requested WASM asset from `sourceDir` into
 * `outDir`, skipping any asset whose source is missing or whose destination
 * already exists.
 *
 * Extracted as a pure, dependency-injected helper so it can be unit-tested
 * against a temp source directory without depending on the real @vercel/og
 * install (whose `yoga.wasm` is only materialized as a side effect of the
 * `vinext:og-font-patch` transform during a build).
 */
export function copyMissingOgWasm(opts: {
  outDir: string;
  sourceDir: string;
  assets: readonly string[];
}): void {
  for (const asset of opts.assets) {
    const src = path.join(opts.sourceDir, asset);
    const dest = path.join(opts.outDir, asset);
    if (fs.existsSync(src) && !fs.existsSync(dest)) {
      fs.copyFileSync(src, dest);
    }
  }
}

// A Node disk-read reference to one of the WASM files above, as the server
// chunks carry it once this plugin pointed it at the emitted or copied file:
// `new URL("./hb.wasm", import.meta.url)`, `new URL("../media/resvg.<hash>.wasm", ...)`.
const OG_WASM_URL_RE =
  /new URL\(\s*(["'`])(\.{1,2}\/(?:[^"'`]*\/)?(?:resvg|yoga|hb)(?:[-.][\w-]+)?\.wasm)\1\s*,\s*import\.meta\.url\s*\)/g;

type RebundledChunk = {
  type: "chunk";
  fileName: string;
  code: string;
  moduleIds: string[];
  map?: ChunkSourceMap | null;
};

/**
 * Carry the OG WASM files into a host's re-bundled server output.
 *
 * Nitro bundles the RSC and SSR service output again into
 * `.output/server`. The disk-read references survive as text, but they are
 * relative to the service chunk they came from, and the files this plugin
 * placed beside those chunks stay behind, so `ImageResponse` failed with
 * ENOENT for hb.wasm (#3691). For each reference in a final chunk, find the
 * file next to the module it came from, emit it beside the chunk and point
 * the reference at it.
 */
export function carryOgWasmIntoRebundledOutput(
  bundle: Record<string, { type: string; fileName: string; code?: string; moduleIds?: string[] }>,
  emitAsset: (fileName: string, source: Uint8Array) => void,
): void {
  const emitted = new Set<string>();
  for (const output of Object.values(bundle)) {
    if (output.type !== "chunk" || typeof output.code !== "string") continue;
    const chunk = output as RebundledChunk;
    if (!chunk.code.includes(".wasm")) continue;
    const chunkDir = path.dirname(chunk.fileName);
    const edits: SourceEdit[] = [];
    for (const match of chunk.code.matchAll(OG_WASM_URL_RE)) {
      const [reference, quote, relPath] = match;
      const source = findReferencedFile(chunk.moduleIds ?? [], relPath);
      if (source === null) continue;
      const fileName = path.join(chunkDir === "." ? "" : chunkDir, path.basename(source));
      if (!emitted.has(fileName) && !(fileName in bundle)) {
        emitAsset(fileName, fs.readFileSync(source));
        emitted.add(fileName);
      }
      edits.push({
        start: match.index,
        end: match.index + reference.length,
        content: `new URL(${quote}./${path.basename(source)}${quote}, import.meta.url)`,
      });
    }
    if (edits.length === 0) continue;
    // Keep the chunk's map pointing at the original sources, not at the
    // chunk text before this rewrite.
    if (chunk.map) chunk.map = sourcemapThroughEdits(chunk.map, chunk.code, edits);
    chunk.code = applySourceEdits(chunk.code, edits);
  }
}

/**
 * The file a module-relative path names, resolved from the modules of a
 * chunk. When the host bundled @vercel/og itself, vinext:og-harfbuzz pointed
 * the loader at an `hb.wasm` beside @vercel/og's dist, which the package
 * doesn't ship; that one is the harfbuzzjs binary the bundle was built from.
 */
function findReferencedFile(moduleIds: readonly string[], relPath: string): string | null {
  for (const id of moduleIds) {
    if (id.startsWith("\0") || !path.isAbsolute(id)) continue;
    const candidate = path.resolve(path.dirname(id.replace(/\?.*$/, "")), relPath);
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
  }
  if (relPath !== "./hb.wasm") return null;
  const ogEntry = moduleIds.find((id) =>
    /[\\/]@vercel[\\/]og[\\/]dist[\\/]index\.node\.js(?:\?.*)?$/.test(id),
  );
  return ogEntry ? resolveHarfbuzzWasmPath(ogEntry.replace(/\?.*$/, "")) : null;
}

/**
 * Create the `vinext:og-assets` Vite plugin.
 *
 * Ensures each @vercel/og WASM module (resvg.wasm, yoga.wasm) ships exactly once
 * in the RSC output, with every loader strategy resolving to that single file:
 *
 *   1. `generateBundle` (post): if the bundler already emitted the WASM as a
 *      hashed asset (from the `import("./x.wasm?module")` path), rewrite the
 *      Node.js fallback reference `new URL("./x.wasm", import.meta.url)` in each
 *      chunk to point at that emitted asset (a sibling under `_next/static/`).
 *      This deduplicates without copying a second root file.
 *   2. `writeBundle` (post): for any referenced WASM that was NOT emitted as an
 *      asset (e.g. a build that inlined or skipped it), copy a single root copy
 *      from @vercel/og's dist so the Node.js disk-read fallback still works.
 *
 * The decision keys off "did the bundler emit this asset?", never the deploy
 * target — so it helps Node/self-hosted builds as well as Cloudflare Workers.
 */
export function createOgAssetsPlugin(): Plugin {
  // Bases whose fallback reference was rewritten to an emitted asset in
  // generateBundle; writeBundle must NOT copy a second root copy for these.
  //
  // Cross-hook dependency: this is written in generateBundle and read in
  // writeBundle, which Rollup runs in that order within a single env build.
  // Both the RSC and SSR builds use it, so it is keyed by environment: a build
  // never reads another environment's result, however env builds are ordered.
  const dedupedBasesByEnvironment = new Map<string, Set<string>>();

  return {
    name: "vinext:og-assets",
    apply: "build",
    enforce: "post",

    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const envName = this.environment?.name;
        if (envName === "nitro") {
          carryOgWasmIntoRebundledOutput(bundle as never, (fileName, source) =>
            this.emitFile({ type: "asset", fileName, source }),
          );
          return;
        }
        if (envName !== "rsc" && envName !== "ssr") return;

        const dedupedBases = new Set<string>();
        dedupedBasesByEnvironment.set(envName, dedupedBases);

        const chunks = Object.values(bundle).filter(
          (o): o is typeof o & { type: "chunk"; code: string } => o.type === "chunk",
        );
        // Every base's rewrites of a chunk, applied together below so the
        // chunk's map is moved through them once and keeps pointing at the
        // original sources.
        const chunkEdits = new Map<(typeof chunks)[number], SourceEdit[]>();

        for (const base of OG_WASM_ASSETS) {
          // Only act if some chunk references this WASM at all.
          const referenced = chunks.some((c) => c.code.includes(base));
          if (!referenced) continue;

          // `hb` is a short, generic stem, and Vite hashes may contain `-`, so
          // the name alone cannot tell hb-<hash>.wasm from an app's
          // hb-font-<hash>.wasm. Accept only the real HarfBuzz binary.
          const emitted = findEmittedWasmAsset(
            bundle as never,
            base,
            base === "hb.wasm"
              ? fs.readFileSync(
                  resolveHarfbuzzWasmPath(createRequire(import.meta.url).resolve("@vercel/og")),
                )
              : undefined,
          );

          for (const chunk of chunks) {
            const re = fallbackUrlRegex(base);
            const chunkDir = path.dirname(chunk.fileName);
            const rel = path.relative(chunkDir, emitted ?? base);
            const ref = rel.startsWith(".") ? rel : `./${rel}`;

            // Offsets are into the chunk as the bundler produced it: the code
            // changes only once every base is done, and the bases' references
            // never overlap (each names its own file).
            for (const m of chunk.code.matchAll(re)) {
              const quote = m[1];
              let edits = chunkEdits.get(chunk);
              if (!edits) {
                edits = [];
                chunkEdits.set(chunk, edits);
              }
              edits.push({
                start: m.index,
                end: m.index + m[0].length,
                content: `new URL(${quote}${ref}${quote}, import.meta.url)`,
              });
            }
          }

          // Even if the fallback reference wasn't found (e.g. unexpected minifier
          // shape), the emitted asset still satisfies the workerd loader, so the
          // root copy is redundant. Mark as deduped to avoid shipping it twice.
          if (emitted) dedupedBases.add(base);
        }

        for (const [chunk, edits] of chunkEdits) {
          // Only a chunk that already carries a map gets one (server builds
          // may omit sourcemaps, and then `chunk.map` stays null). magic-string's
          // SourceMap has the bundler's fields and toString/toUrl but is
          // nominally distinct, so cast it.
          if (chunk.map) {
            chunk.map = sourcemapThroughEdits(chunk.map, chunk.code, edits) as typeof chunk.map;
          }
          chunk.code = applySourceEdits(chunk.code, edits);
        }
      },
    },

    writeBundle: {
      sequential: true,
      order: "post",
      async handler(options, bundle) {
        const envName = this.environment?.name;
        if (envName !== "rsc" && envName !== "ssr") return;

        const outDir = options.dir;
        if (!outDir) return;

        // Only copy if the bundle actually references these files. Scan every
        // emitted chunk, not just index.js: @vercel/og is lazily imported by the
        // next/og shim, so the asset reference lives in its own code-split chunk
        // rather than the main entry.
        const chunkCode = Object.values(bundle)
          .map((output) => (output.type === "chunk" ? output.code : ""))
          .join("\n");
        const dedupedBases = dedupedBasesByEnvironment.get(envName);
        dedupedBasesByEnvironment.delete(envName);
        const referencedAssets = OG_WASM_ASSETS.filter(
          (asset) => chunkCode.includes(asset) && !dedupedBases?.has(asset),
        );
        if (referencedAssets.length === 0) return;

        // Find @vercel/og in node_modules and copy only the missing WASM sources.
        try {
          const require = createRequire(import.meta.url);
          const ogPkgPath = require.resolve("@vercel/og/package.json");
          const ogDistDir = path.join(path.dirname(ogPkgPath), "dist");

          copyMissingOgWasm({
            outDir,
            sourceDir: ogDistDir,
            assets: referencedAssets.filter((asset) => asset !== "hb.wasm"),
          });
          if (referencedAssets.includes("hb.wasm")) {
            copyMissingOgWasm({
              outDir,
              sourceDir: path.dirname(resolveHarfbuzzWasmPath(ogPkgPath)),
              assets: ["hb.wasm"],
            });
          }
        } catch {
          // @vercel/og not installed — nothing to copy
        }
      },
    },
  } satisfies Plugin;
}
