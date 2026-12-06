import { ASSET_PREFIX_URL_DIR, resolveAssetUrlPrefix, resolveAssetsDir } from "./asset-prefix.js";
import { appendDeploymentIdQuery } from "./deployment-id.js";

const FONT_FILE_RE = /\.(?:woff2?|ttf|otf|eot)$/i;

export function renderVinextBuiltUrl(
  filename: string,
  assetPrefix: string,
  deploymentId?: string,
  hostType?: "js" | "css" | "html",
  hostId?: string,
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
  // Native ESM resolves a chunk's imports relative to the importing module URL.
  // Adding a deployment query to URLs embedded in JavaScript gives the entry a
  // different module identity while its relative imports remain unversioned,
  // splitting React/RSC singleton state across duplicate module graphs.
  const workerPath = `${ASSET_PREFIX_URL_DIR}/workers/`;
  const belongsToWorkerGraph = filename.includes(workerPath) || hostId?.includes(workerPath);
  if (hostType === "js" && !belongsToWorkerGraph) return url;
  // A font file is a content-hashed immutable asset, and its preload names it
  // with no deployment query: a stylesheet's `url()` must name it the same
  // way, or the browser fetches it twice. next/font CSS is such a stylesheet.
  if (hostType === "css" && FONT_FILE_RE.test(filename.split(/[?#]/)[0])) return url;
  return appendDeploymentIdQuery(url, deploymentId);
}
