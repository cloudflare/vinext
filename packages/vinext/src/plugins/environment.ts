type PluginEnvironment = {
  name: string;
  config: {
    consumer?: string;
  };
};

/** Whether a Vite environment produces server-consumed output. */
export function isServerEnvironment(environment: PluginEnvironment): boolean {
  return environment.name !== "client" && environment.config.consumer !== "client";
}

const CLOUDFLARE_WORKER_ENTRY_ID = "virtual:cloudflare/worker-entry";

type ResolvedEnvironmentConfig = {
  build: { manifest?: unknown; rolldownOptions?: { input?: unknown } };
};

/**
 * Whether a resolved environment is a Worker the Cloudflare Vite plugin
 * builds from its own entry: the entry Worker or an auxiliary one, never a
 * child environment or Vite's default `ssr` environment.
 */
function isCloudflareWorkerEnvironment(config: ResolvedEnvironmentConfig): boolean {
  const input = config.build.rolldownOptions?.input;
  if (typeof input === "string") return input === CLOUDFLARE_WORKER_ENTRY_ID;
  const entries = Array.isArray(input)
    ? input
    : input && typeof input === "object"
      ? Object.values(input)
      : [];
  return entries.includes(CLOUDFLARE_WORKER_ENTRY_ID);
}

/**
 * The names of the auxiliary Workers the Cloudflare Vite plugin builds.
 *
 * @cloudflare/vite-plugin 1.x marks its entry Worker: it sets `build.manifest`
 * to `true` in the entry Worker's environment and to `false` in every
 * auxiliary Worker's (`createCloudflareEnvironmentOptions`). In a build it
 * also sets it to `true` for an `experimental.prerenderWorker`, so that Worker
 * is never counted as auxiliary and keeps the stages, on purpose: a prerender
 * Worker that runs vinext's fetch handler dispatches to the multi-stage
 * adapter's response-stage exports as the entry Worker does. 2.x sets neither,
 * and vinext's `vinext:cloudflare-worker-manifest` plugin then enables it on
 * every Pages Router Worker. When the Workers don't disagree, the entry Worker
 * can't be told apart and the set is empty.
 */
export function getCloudflareAuxiliaryWorkerNames(
  environments: Record<string, ResolvedEnvironmentConfig>,
): ReadonlySet<string> {
  const workers = Object.entries(environments).filter(([, config]) =>
    isCloudflareWorkerEnvironment(config),
  );
  const auxiliary = workers.filter(([, config]) => !config.build.manifest);
  if (auxiliary.length === 0 || auxiliary.length === workers.length) return new Set();
  return new Set(auxiliary.map(([name]) => name));
}
