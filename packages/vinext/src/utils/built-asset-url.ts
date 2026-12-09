import { ASSET_PREFIX_URL_DIR, resolveAssetUrlPrefix, resolveAssetsDir } from "./asset-prefix.js";
import { appendDeploymentIdQuery } from "./deployment-id.js";

const FONT_FILE_RE = /\.(?:woff2?|ttf|otf|eot)$/i;

export function renderVinextBuiltUrl(
  filename: string,
  assetPrefix: string,
  deploymentId?: string,
  hostType?: "js" | "css" | "html",
  _hostId?: string,
): string {
  const urlPrefix = resolveAssetUrlPrefix(assetPrefix);
  const onDiskDir = resolveAssetsDir(assetPrefix);
  const dirPrefix = onDiskDir + "/";
  const stripped = filename.startsWith(dirPrefix)
    ? filename.slice(dirPrefix.length)
    : filename.startsWith(`${ASSET_PREFIX_URL_DIR}/`)
      ? filename.slice(ASSET_PREFIX_URL_DIR.length + 1)
      : filename;

  const url = urlPrefix + stripped;
  // Like Next.js with Turbopack, every `_next/static` URL carries the
  // deployment query, JS chunks included (test/e2e/app-dir/worker). A chunk's
  // module identity is its full URL, so this is consistent only because every
  // other place a chunk URL is made appends the same query: the relative
  // imports between chunks (plugins/deployment-id-chunk-imports.ts), the
  // server's script and preload tags, and client reference metadata
  // (cloudflare/vinext#3437). Stylesheets carry it as the server's links do;
  // the preload helper skips only a stylesheet linked under the same URL.
  //
  // Font files are content-hashed and preloaded by the bare URL the font
  // shims render (`<link rel="preload">` and the `Link` header). An
  // `@font-face` url() must match it byte for byte, or the browser ignores
  // the preload and downloads the font a second time. next/font CSS is such
  // a stylesheet, and its file can carry a Vite query or hash.
  if ((hostType === "css" || hostType === "js") && FONT_FILE_RE.test(filename.split(/[?#]/)[0])) {
    return url;
  }
  return appendDeploymentIdQuery(url, deploymentId);
}
