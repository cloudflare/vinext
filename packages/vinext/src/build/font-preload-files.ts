import { toSlash } from "pathslash";
import type { Rolldown } from "vite";

/**
 * Next.js-parity for `next/font` preloads of byte-identical files.
 *
 * next-font-loader emits a font file as `static/media/[hash].p.[ext]` when the
 * font is preloaded and `[hash].[ext]` when it isn't (`preload: false`), and
 * NextFontManifestPlugin preloads only the `.p` files
 * (packages/next/src/build/webpack/loaders/next-font-loader/index.ts,
 * packages/next/src/build/webpack/plugins/next-font-manifest-plugin.ts). So a
 * `preload: false` declaration that shares its file's bytes with a preloaded
 * one still gets a file nothing preloads.
 *
 * Vite/Rolldown dedupe emitted assets by content, which would hand both
 * declarations one URL, and the preloaded one's preload would cover the other.
 * The local font transform marks the files of a preloaded declaration with the
 * private query param below, on the asset import and the `url()`s of its CSS
 * alike. Vite keeps the query on the built URL, so after bundling each
 * environment's output names a preloaded file as
 * `<name>.<hash>.<ext>?vinext_font_preload`. This emits a `.p` sibling of the
 * file under an explicit `fileName`, which Rolldown never dedupes (the escape
 * hatch build/css-url-assets.ts uses), and points every marked reference at it.
 * Unmarked references keep the plain file.
 */

export const FONT_PRELOAD_QUERY_PARAM = "vinext_font_preload";

type FontPreloadBundle = Rolldown.OutputBundle;
type EmitPreloadedFontFile = (asset: {
  fileName: string;
  source: Rolldown.OutputAsset["source"];
}) => void;

// A built font file URL's basename followed by the marker, either the whole
// query or its first param (the local font transform always writes it first,
// so a CSS url() marker build/css-url-assets.ts appends can only follow it).
const PRELOADED_FONT_URL_RE = new RegExp(
  `([\\w$.-]+)\\.(woff2|woff|ttf|otf|eot)\\?${FONT_PRELOAD_QUERY_PARAM}(&?)`,
  "g",
);

function basename(fileName: string): string {
  const normalized = toSlash(fileName);
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

/** `local.D6yNGAg7.woff2` -> `local.D6yNGAg7.p.woff2`. */
export function preloadedFontFileName(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return `${fileName.slice(0, dot)}.p${fileName.slice(dot)}`;
}

/** Whether `code` names a font file a preloaded declaration marked. */
export function hasPreloadedFontReference(code: string): boolean {
  return code.includes(`?${FONT_PRELOAD_QUERY_PARAM}`);
}

function rewritePreloadedFontUrls(code: string, onFile: (fileBasename: string) => void): string {
  PRELOADED_FONT_URL_RE.lastIndex = 0;
  return code.replace(
    PRELOADED_FONT_URL_RE,
    (_match, stem: string, extension: string, nextParam: string) => {
      onFile(`${stem}.${extension}`);
      // A following param becomes the query's first.
      return `${stem}.p.${extension}${nextParam ? "?" : ""}`;
    },
  );
}

/**
 * Point the marked font file references of an environment's output (JS chunks
 * and stylesheets) at `.p` siblings, emitting each sibling next to the file
 * through `emitPreloadedFile`, which must call `this.emitFile({ type: "asset",
 * fileName, source })`. A reference to a file this output doesn't hold (another
 * environment emits it) is only renamed: that environment emits the sibling.
 */
export function restorePreloadedFontFiles(
  bundle: FontPreloadBundle,
  emitPreloadedFile: EmitPreloadedFontFile,
): void {
  const assetsByBase = new Map<string, Rolldown.OutputAsset>();
  for (const entry of Object.values(bundle)) {
    if (entry.type === "asset") assetsByBase.set(basename(entry.fileName), entry);
  }
  const emitted = new Set(Object.keys(bundle));
  const emitSibling = (fileBasename: string) => {
    const asset = assetsByBase.get(fileBasename);
    if (!asset) return;
    const fileName = preloadedFontFileName(asset.fileName);
    if (emitted.has(fileName)) return;
    emitted.add(fileName);
    emitPreloadedFile({ fileName, source: asset.source });
  };

  for (const entry of Object.values(bundle)) {
    if (entry.type === "chunk") {
      if (hasPreloadedFontReference(entry.code)) {
        entry.code = rewritePreloadedFontUrls(entry.code, emitSibling);
      }
    } else if (typeof entry.source === "string" && hasPreloadedFontReference(entry.source)) {
      entry.source = rewritePreloadedFontUrls(entry.source, emitSibling);
    }
  }
}
