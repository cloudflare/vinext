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

type EnvironmentOptionsLike = { consumer?: string };

/** The configured environments that build server-consumed output. */
export function serverEnvironmentNames(
  environments: Readonly<Record<string, EnvironmentOptionsLike | undefined>>,
): string[] {
  return Object.keys(environments).filter(
    (name) => name !== "client" && environments[name]?.consumer !== "client",
  );
}

/**
 * The environment name `@cloudflare/vite-plugin` gives a Worker without a
 * `viteEnvironment.name`: its Worker name, with `-` replaced by `_`.
 */
export function workerNameToEnvironmentName(workerName: string): string {
  return workerName.replaceAll("-", "_");
}

/** What the project root says about the Cloudflare entry Worker. */
export type CloudflareEntryWorkerConfig = {
  /**
   * The environment named after the entry Worker's name, from the root
   * Wrangler config, when it has one.
   */
  workerEnvironmentName: string | undefined;
  /**
   * Whether the entry Worker's config is at the project root (a Wrangler
   * config with a `name`, or `cloudflare.config.ts`). Otherwise it comes from
   * `configPath` or an inline `config`, which vinext can't read.
   */
  isAtRoot: boolean;
};

/**
 * The environment that bundles the Pages Router's server in a Cloudflare
 * build, found from what the Cloudflare plugin documents: the entry Worker's
 * environment is its `viteEnvironment.name`, or else its Worker name.
 * Auxiliary Workers' environments are named after their own Workers.
 *
 * 1. An environment named after the entry Worker is the entry Worker.
 * 2. Otherwise the entry Worker's environment was renamed, and `ssr` is the
 *    name vinext documents for it (`cloudflare({ viteEnvironment: { name:
 *    "ssr" } })`, what `vinext init` writes), as the App Router's is `rsc`.
 *    Only when the entry Worker's config is at the project root, so vinext
 *    knows its name, and without an `rsc` environment: `rsc` beside `ssr` may
 *    be the entry Worker with `ssr` as its child (the App Router layout) or an
 *    auxiliary Worker named `rsc`.
 *
 * Returns `undefined` when neither applies. vinext then keeps adding its
 * server to every server environment, as before, rather than guess.
 */
export function findPagesCloudflareServerEnvironment(
  environments: Readonly<Record<string, EnvironmentOptionsLike | undefined>>,
  entryWorker: CloudflareEntryWorkerConfig,
): string | undefined {
  const serverNames = serverEnvironmentNames(environments);
  const { workerEnvironmentName } = entryWorker;
  if (workerEnvironmentName !== undefined && serverNames.includes(workerEnvironmentName)) {
    return workerEnvironmentName;
  }
  return entryWorker.isAtRoot && serverNames.includes("ssr") && !serverNames.includes("rsc")
    ? "ssr"
    : undefined;
}
