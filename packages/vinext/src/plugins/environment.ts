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

/**
 * Whether a resolved environment is a Worker the Cloudflare Vite plugin
 * builds from its own entry: the entry Worker or an auxiliary one, never a
 * child environment or Vite's default `ssr` environment.
 */
export function isCloudflareWorkerEnvironment(
  config: { build: { rolldownOptions?: { input?: unknown } } } | undefined,
): boolean {
  const input = config?.build.rolldownOptions?.input;
  if (typeof input === "string") return input === CLOUDFLARE_WORKER_ENTRY_ID;
  const entries = Array.isArray(input)
    ? input
    : input && typeof input === "object"
      ? Object.values(input)
      : [];
  return entries.includes(CLOUDFLARE_WORKER_ENTRY_ID);
}
