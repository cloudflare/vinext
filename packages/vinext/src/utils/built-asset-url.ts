import { ASSET_PREFIX_URL_DIR, resolveAssetUrlPrefix, resolveAssetsDir } from "./asset-prefix.js";
import { appendDeploymentIdQuery } from "./deployment-id.js";

export function renderVinextBuiltUrl(
  filename: string,
  assetPrefix: string,
  deploymentId?: string,
  hostType?: "js" | "css" | "html",
  hostId?: string,
  versionStylesheetsInJs = true,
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
  //
  // A stylesheet has no module identity, and it keeps the deployment query:
  // the server links it with one (as Next.js does), and Vite's preload helper
  // only skips a stylesheet whose `<link>` already has the same href. Without
  // the query it appends a second link at the end of the head, after the
  // server-rendered styled-jsx `<style>` tags, which then lose the cascade.
  // Before Vite 8.3.2 the preload helper takes a stylesheet URL with a query
  // for a script, so there it stays unversioned (`versionStylesheetsInJs`).
  const workerPath = `${ASSET_PREFIX_URL_DIR}/workers/`;
  const belongsToWorkerGraph = filename.includes(workerPath) || hostId?.includes(workerPath);
  const isStylesheet = versionStylesheetsInJs && filename.endsWith(".css");
  return hostType === "js" && !belongsToWorkerGraph && !isStylesheet
    ? url
    : appendDeploymentIdQuery(url, deploymentId);
}
