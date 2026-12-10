import { ASSET_PREFIX_URL_DIR, resolveAssetUrlPrefix, resolveAssetsDir } from "./asset-prefix.js";
import { appendDeploymentIdQuery } from "./deployment-id.js";

const CSS_FILE_RE = /\.css$/;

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
  // Stylesheets have no module identity, and the server renders their links
  // with the deployment query. The preload helper only skips a stylesheet a
  // link already has with the same URL, so an unversioned URL would load it
  // again, after styles the server rendered later in the head.
  const workerPath = `${ASSET_PREFIX_URL_DIR}/workers/`;
  const belongsToWorkerGraph = filename.includes(workerPath) || hostId?.includes(workerPath);
  return hostType === "js" && !belongsToWorkerGraph && !CSS_FILE_RE.test(filename)
    ? url
    : appendDeploymentIdQuery(url, deploymentId);
}
