/**
 * Skew protection for Cloudflare Workers, aligned with OpenNext's
 * (@opennextjs/cloudflare, src/cli/templates/skew-protection.ts and
 * src/cli/commands/skew-protection.ts).
 *
 * A client loaded from an older deployment names it: vinext sends
 * `x-deployment-id` on its RSC, data and action requests and `?dpl=` on asset
 * URLs, as Next.js does with `deploymentId`. `vinext-cloudflare deploy
 * --skew-protection` records, on every Worker version it uploads, which
 * version serves each recent deployment id, in the Worker variable below.
 * The current version answers a request naming another deployment by
 * proxying it to that version's preview URL, so an open tab keeps talking to
 * the code it was rendered by until it reloads.
 */

import { getDeploymentId, NEXT_DEPLOYMENT_ID_HEADER } from "../utils/deployment-id.js";

/** Worker variable holding the deployment mapping (OpenNext's `CF_DEPLOYMENT_MAPPING`). */
export const VINEXT_SKEW_PROTECTION_VAR = "VINEXT_SKEW_PROTECTION";

/** Version id placeholder for the version that carries the mapping (OpenNext's `CURRENT_VERSION_ID`). */
export const SKEW_PROTECTION_CURRENT_VERSION = "current";

/**
 * The variable's value. OpenNext keeps the Worker name and the preview
 * domain in separate variables (`CF_WORKER_NAME`, `CF_PREVIEW_DOMAIN`); vinext
 * writes the three together at deploy, so the runtime needs nothing else.
 */
export type SkewProtectionConfig = {
  v: 1;
  /** The Worker's script name, the middle label of its preview URLs. */
  workerName: string;
  /** The account's workers.dev subdomain, without `.workers.dev`. */
  subdomain: string;
  /** Deployment id → Worker version id, or `"current"` for this version. */
  deployments: Record<string, string>;
};

export function serializeSkewProtectionConfig(config: SkewProtectionConfig): string {
  return JSON.stringify(config);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((entry) => typeof entry === "string")
  );
}

/** Parse the variable, or `null` when it is absent or not one vinext wrote. */
export function parseSkewProtectionConfig(value: unknown): SkewProtectionConfig | null {
  if (typeof value !== "string" || value.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const config = parsed as Partial<SkewProtectionConfig>;
  if (
    config.v !== 1 ||
    typeof config.workerName !== "string" ||
    config.workerName.length === 0 ||
    typeof config.subdomain !== "string" ||
    config.subdomain.length === 0 ||
    !isStringRecord(config.deployments)
  ) {
    return null;
  }
  return {
    v: 1,
    workerName: config.workerName,
    subdomain: config.subdomain.replace(/\.workers\.dev$/, ""),
    deployments: config.deployments,
  };
}

let cachedRaw: string | undefined;
let cachedConfig: SkewProtectionConfig | null = null;

function readSkewProtectionConfig(env: unknown): SkewProtectionConfig | null {
  if (typeof env !== "object" || env === null) return null;
  const raw: unknown = Reflect.get(env, VINEXT_SKEW_PROTECTION_VAR);
  if (typeof raw !== "string") return null;
  // An isolate serves one version, so its variable never changes; parse once.
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedConfig = parseSkewProtectionConfig(raw);
  }
  return cachedConfig;
}

/** The preview hostname of a Worker version, as Cloudflare names it. */
export function versionPreviewHostname(
  versionId: string,
  config: Pick<SkewProtectionConfig, "workerName" | "subdomain">,
): string {
  // https://developers.cloudflare.com/workers/configuration/previews/
  return `${versionId.split("-")[0]}-${config.workerName}.${config.subdomain}.workers.dev`;
}

/**
 * Route a request naming an older deployment to the version that served it.
 * `undefined` lets this version answer: no mapping, a request for this
 * deployment or an unknown one, a request already on a workers.dev host
 * (preview URLs included, which is where the proxied request lands), or a
 * Node host.
 */
export function maybeGetSkewProtectionResponse(
  request: Request,
  env: unknown,
  ctx: object | undefined,
  defaultHostRuntime: "node" | "worker" = "worker",
  fetchImpl: typeof fetch = fetch,
): Promise<Response> | undefined {
  const hostRuntime = ctx === undefined ? undefined : Reflect.get(ctx, "hostRuntime");
  if ((hostRuntime ?? defaultHostRuntime) === "node") return undefined;
  const config = readSkewProtectionConfig(env);
  if (!config) return undefined;

  const url = new URL(request.url);
  // OpenNext's maybeGetSkewProtectionResponse: only the custom domains of
  // the deployed version are protected.
  if (url.hostname === "localhost" || url.hostname.endsWith(".workers.dev")) return undefined;

  const requestedDeploymentId =
    request.headers.get(NEXT_DEPLOYMENT_ID_HEADER) ?? url.searchParams.get("dpl");
  if (!requestedDeploymentId || requestedDeploymentId === getDeploymentId()) return undefined;
  if (!Object.hasOwn(config.deployments, requestedDeploymentId)) return undefined;
  const versionId = config.deployments[requestedDeploymentId];
  if (!versionId || versionId === SKEW_PROTECTION_CURRENT_VERSION) return undefined;

  url.hostname = versionPreviewHostname(versionId, config);
  url.port = "";
  url.protocol = "https:";
  // As OpenNext does, drop `origin`: the preview host differs from it, and a
  // POST such as a Server Action would fail its origin check.
  const headers = new Headers(request.headers);
  headers.delete("origin");
  return fetchImpl(new Request(url, request), { headers });
}
