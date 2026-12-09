/**
 * Deploy side of skew protection, aligned with OpenNext's
 * (@opennextjs/cloudflare, src/cli/commands/skew-protection.ts and
 * src/cli/utils/cloudflare-api.ts). The runtime side is
 * vinext/internal/server/skew-protection.
 *
 * Every version `vinext-cloudflare deploy --skew-protection` uploads carries
 * a Worker variable mapping each recent `deploymentId` to the Worker version
 * that served it:
 *
 *   { "<this deploymentId>": "current", "<older id>": "<version id>", ... }
 *
 * A version id only exists once its upload finishes, so the version being
 * uploaded is `"current"`. Before the next upload, the mapping is read back
 * from the newest version, its `"current"` becomes that version's id, ids
 * whose version is no longer listed are dropped, and the new deploymentId
 * becomes `"current"`. The mapping a version carries is the record of the
 * deployment ids it knows.
 */

import fs from "node:fs";
import {
  parseSkewProtectionConfig,
  serializeSkewProtectionConfig,
  SKEW_PROTECTION_CURRENT_VERSION,
  VINEXT_SKEW_PROTECTION_VAR,
  type SkewProtectionConfig,
} from "vinext/internal/server/skew-protection";
import { resolveBuildOutputDefaultWorkerConfigPath } from "./build-output.js";

export { VINEXT_SKEW_PROTECTION_VAR };

/** OpenNext's MAX_NUMBER_OF_VERSIONS. */
export const DEFAULT_SKEW_PROTECTION_MAX_VERSIONS = 20;
/** OpenNext's MAX_VERSION_AGE_DAYS. */
export const DEFAULT_SKEW_PROTECTION_MAX_AGE_DAYS = 7;
const MS_PER_DAY = 24 * 3600 * 1000;

/** Worker-version triggers that upload code and assets (OpenNext's UPLOAD_TRIGGER_TYPES). */
const UPLOAD_TRIGGER_TYPES = new Set(["upload", "version_upload"]);

const CLOUDFLARE_API_BASE_URL = "https://api.cloudflare.com/client/v4";
const MAX_ATTEMPTS = 3;
const INITIAL_RETRY_DELAY_MS = 500;
const MAX_RETRY_AFTER_MS = 60_000;
const REQUEST_TIMEOUT_MS = 60_000;

export type SkewProtectionApi = {
  accountId: string;
  apiToken: string;
  fetch?: typeof fetch;
  /** Wait between retries; tests replace it. */
  sleep?: (ms: number) => Promise<void>;
};

export class CloudflareApiError extends Error {
  constructor(
    readonly status: number,
    readonly errors: { code: number; message: string }[] = [],
  ) {
    const details = errors.length
      ? errors.map(({ code, message }) => `${message} [code: ${code}]`).join(", ")
      : "no error details";
    super(`Cloudflare API request failed with status ${status}: ${details}`);
    this.name = "CloudflareApiError";
  }
}

type CloudflareEnvelope<T> = {
  success?: boolean;
  errors?: { code: number; message: string }[];
  result: T;
  result_info?: { total_pages?: number };
};

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function retryAfterMs(headers: Headers): number | undefined {
  const value = headers.get("Retry-After");
  if (value === null) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/** One Cloudflare API GET, retried like OpenNext's client: network errors, 408, 429 and 5xx. */
async function cloudflareGet<T>(
  path: string,
  api: SkewProtectionApi,
  query: Record<string, string | number> = {},
): Promise<CloudflareEnvelope<T>> {
  const url = new URL(`${CLOUDFLARE_API_BASE_URL}${path}`);
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, String(value));
  const fetchImpl = api.fetch ?? fetch;
  const sleep = api.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers: {
          Accept: "application/json",
          // OpenNext: compressed responses failed to decode (#1285, #1296).
          "Accept-Encoding": "identity",
          Authorization: `Bearer ${api.apiToken}`,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      lastError = error;
      if (attempt < MAX_ATTEMPTS) await sleep(INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1));
      continue;
    }
    let body: CloudflareEnvelope<T> | undefined;
    try {
      const parsed: unknown = await response.json();
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        body = parsed as CloudflareEnvelope<T>;
      }
    } catch {
      body = undefined;
    }
    if (response.ok && body?.success) return body;
    const error = new CloudflareApiError(
      response.status,
      Array.isArray(body?.errors) ? body.errors : [],
    );
    if (!isRetryableStatus(response.status) || attempt === MAX_ATTEMPTS) throw error;
    const requested = retryAfterMs(response.headers);
    if (requested !== undefined && requested > MAX_RETRY_AFTER_MS) throw error;
    lastError = error;
    await sleep(requested ?? INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1));
  }
  throw lastError;
}

type WorkerVersion = {
  id?: string;
  metadata?: { created_on?: string; annotations?: Record<string, string> };
  resources?: { bindings?: { name: string; type: string; text?: string }[] };
};

function versionsPath(accountId: string, scriptName: string): string {
  return `/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(scriptName)}/versions`;
}

/**
 * The Worker's recent versions that uploaded code, newest first: at most
 * `maxNumberOfVersions`, none older than `afterTimeMs`. Empty when the
 * Worker was never deployed. OpenNext's `listWorkerVersions`.
 */
export async function listWorkerVersions(
  scriptName: string,
  api: SkewProtectionApi,
  options: { afterTimeMs?: number; maxNumberOfVersions?: number } = {},
): Promise<{ id: string; createdOnMs: number }[]> {
  const {
    afterTimeMs = Date.now() - DEFAULT_SKEW_PROTECTION_MAX_AGE_DAYS * MS_PER_DAY,
    maxNumberOfVersions = DEFAULT_SKEW_PROTECTION_MAX_VERSIONS,
  } = options;
  const versions: { id: string; createdOnMs: number }[] = [];
  try {
    pages: for (let page = 1; ; page++) {
      const { result, result_info } = await cloudflareGet<{ items?: WorkerVersion[] } | null>(
        versionsPath(api.accountId, scriptName),
        api,
        { page },
      );
      const items = result?.items ?? [];
      for (const version of items) {
        const id = version.id;
        const createdOn = version.metadata?.created_on;
        if (!id || !createdOn) continue;
        const createdOnMs = new Date(createdOn).getTime();
        if (createdOnMs < afterTimeMs) break pages;
        // A secret or service-token change creates a version without the
        // assets bundle; versions without the annotation are kept.
        const triggeredBy = version.metadata?.annotations?.["workers/triggered_by"];
        if (triggeredBy !== undefined && !UPLOAD_TRIGGER_TYPES.has(triggeredBy)) continue;
        versions.push({ id, createdOnMs });
        if (versions.length >= maxNumberOfVersions) break pages;
      }
      const totalPages = result_info?.total_pages;
      if (items.length === 0 || (totalPages !== undefined && page >= totalPages)) break;
    }
  } catch (error) {
    // The Worker has not been deployed before: no previous versions.
    if (error instanceof CloudflareApiError && error.status === 404) return [];
    throw error;
  }
  return versions.sort((a, b) => b.createdOnMs - a.createdOnMs);
}

/** The mapping a version was uploaded with, or `{}`. OpenNext's `getExistingDeploymentMapping`. */
export async function getExistingDeploymentMapping(
  scriptName: string,
  versionId: string,
  api: SkewProtectionApi,
): Promise<Record<string, string>> {
  const { result } = await cloudflareGet<WorkerVersion>(
    `${versionsPath(api.accountId, scriptName)}/${encodeURIComponent(versionId)}`,
    api,
  );
  for (const binding of result?.resources?.bindings ?? []) {
    if (
      binding.name === VINEXT_SKEW_PROTECTION_VAR &&
      binding.type === "plain_text" &&
      binding.text !== undefined
    ) {
      return parseSkewProtectionConfig(binding.text)?.deployments ?? {};
    }
  }
  return {};
}

/** The account's workers.dev subdomain, the last label of every preview URL. */
export async function getWorkersSubdomain(api: SkewProtectionApi): Promise<string> {
  const { result } = await cloudflareGet<{ subdomain?: string }>(
    `/accounts/${encodeURIComponent(api.accountId)}/workers/subdomain`,
    api,
  );
  if (!result?.subdomain) {
    throw new Error(
      "[vinext] Skew protection needs the account's workers.dev subdomain, and this account has none. " +
        "Register one under Workers & Pages in the Cloudflare dashboard.",
    );
  }
  return result.subdomain;
}

/**
 * OpenNext's `updateDeploymentMapping`: the previous `"current"` becomes the
 * newest listed version, ids whose version is no longer listed are dropped,
 * and `deploymentId` becomes `"current"`.
 */
export function updateDeploymentMapping(
  mapping: Record<string, string>,
  versions: { id: string }[],
  deploymentId: string,
): Record<string, string> {
  const next: Record<string, string> = { [deploymentId]: SKEW_PROTECTION_CURRENT_VERSION };
  const versionIds = new Set(versions.map((version) => version.id));
  for (const [deployment, version] of Object.entries(mapping)) {
    if (version === SKEW_PROTECTION_CURRENT_VERSION && versions.length > 0) {
      next[deployment] = versions[0]!.id;
    } else if (versionIds.has(version)) {
      next[deployment] = version;
    }
  }
  return next;
}

export type SkewProtectionRequirements = {
  deploymentId: string | undefined;
  previewUrls: boolean;
  apiToken: string | undefined;
  accountId: string | undefined;
  workerName: string | undefined;
  /** Where preview URLs are turned on, for the error message. */
  configHint: string;
};

/**
 * Every requirement skew protection has, checked together so one deploy
 * names all that are missing. OpenNext exits on the first missing variable
 * (`getDeploymentMapping`); the requirements are the same.
 */
export function assertSkewProtectionRequirements(
  requirements: SkewProtectionRequirements,
): asserts requirements is SkewProtectionRequirements & {
  deploymentId: string;
  apiToken: string;
  accountId: string;
  workerName: string;
} {
  const problems: string[] = [];
  if (!requirements.deploymentId) {
    problems.push(
      "Set `deploymentId` in your Next.js config. Clients send it with their requests, and it names the version that served them.",
    );
  }
  if (!requirements.previewUrls) {
    problems.push(
      `Turn on Preview URLs (${requirements.configHint}). Requests from an older deployment are proxied to that version's Preview URL.`,
    );
  }
  if (!requirements.apiToken) {
    problems.push(
      "Set CLOUDFLARE_API_TOKEN to a token with Workers Scripts: Read. Deploy reads the Worker's recent versions with it.",
    );
  }
  if (!requirements.accountId) {
    problems.push(
      "Set CLOUDFLARE_ACCOUNT_ID (or `account_id` in your Wrangler config) to the Worker's account.",
    );
  }
  if (!requirements.workerName) {
    problems.push("Name the Worker in your config, or pass --name.");
  }
  if (problems.length > 0) {
    throw new Error(
      `[vinext] --skew-protection is missing what it needs:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`,
    );
  }
}

/**
 * The variable this upload carries. Throws when the deploymentId was already
 * deployed: its clients would be routed to the older version.
 */
export async function resolveSkewProtectionVar(options: {
  api: SkewProtectionApi;
  deploymentId: string;
  workerName: string;
  maxVersions?: number;
  maxAgeDays?: number;
  now?: number;
}): Promise<string> {
  const { api, deploymentId, workerName } = options;
  const now = options.now ?? Date.now();
  const [versions, subdomain] = await Promise.all([
    listWorkerVersions(workerName, api, {
      afterTimeMs: now - (options.maxAgeDays ?? DEFAULT_SKEW_PROTECTION_MAX_AGE_DAYS) * MS_PER_DAY,
      maxNumberOfVersions: options.maxVersions ?? DEFAULT_SKEW_PROTECTION_MAX_VERSIONS,
    }),
    getWorkersSubdomain(api),
  ]);
  const existing =
    versions.length === 0
      ? {}
      : await getExistingDeploymentMapping(workerName, versions[0]!.id, api);
  if (Object.hasOwn(existing, deploymentId)) {
    throw new Error(
      `[vinext] The deploymentId "${deploymentId}" was already deployed. Skew protection needs a new deploymentId for every deploy: update it in your Next.js config and rebuild.`,
    );
  }
  const config: SkewProtectionConfig = {
    v: 1,
    workerName,
    subdomain,
    deployments: updateDeploymentMapping(existing, versions, deploymentId),
  };
  return serializeSkewProtectionConfig(config);
}

/**
 * Put the variable into the Build Output Worker config `cf deploy --prebuilt`
 * and `cf workers versions create --prebuilt` upload, as a text binding.
 */
export function writeBuildOutputSkewProtectionVar(root: string, value: string): void {
  const configPath = resolveBuildOutputDefaultWorkerConfigPath(root);
  const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
  const env =
    typeof config.env === "object" && config.env !== null && !Array.isArray(config.env)
      ? (config.env as Record<string, unknown>)
      : {};
  config.env = { ...env, [VINEXT_SKEW_PROTECTION_VAR]: { type: "text", value } };
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

/**
 * What the Build Output Worker config says about skew protection's
 * requirements: whether it serves Preview URLs (`previewUrls`, false by
 * default in @cloudflare/config) and its `accountId`, when set.
 */
export function readBuildOutputSkewProtectionTarget(root: string): {
  accountId: string | undefined;
  previewUrls: boolean;
} {
  const configPath = resolveBuildOutputDefaultWorkerConfigPath(root);
  let config: { accountId?: unknown; previewUrls?: unknown } = {};
  try {
    config = JSON.parse(fs.readFileSync(configPath, "utf8")) as typeof config;
  } catch {
    // A missing Build Output fails the deploy itself with a clearer error.
  }
  return {
    accountId:
      typeof config.accountId === "string" && config.accountId ? config.accountId : undefined,
    previewUrls: config.previewUrls === true,
  };
}

/**
 * `--var NAME:VALUE` arguments for `wrangler deploy` and `wrangler versions
 * upload`. Wrangler splits each at its first colon and joins the rest back
 * with colons (`collectKeyValues`, src/utils/collectKeyValues.ts; wrangler
 * 4.153.0 wrangler-dist/cli.js:221267-221273, called for both commands by
 * `mergeSharedConfigArgs` at cli.js:221424), then uploads each as a
 * `plain_text` binding (cli.js:184026-184027). The JSON value, colons
 * included, reaches the Worker intact; the name has no colon. The arguments
 * go to a spawned process without a shell, so nothing re-quotes them.
 */
export function buildWranglerVarArgs(vars: Readonly<Record<string, string>> | undefined): string[] {
  if (!vars) return [];
  return Object.entries(vars).flatMap(([name, value]) => ["--var", `${name}:${value}`]);
}
