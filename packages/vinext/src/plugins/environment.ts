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

type EnvironmentOptionsLike = {
  consumer?: string;
  build?: { manifest?: unknown } | null;
};

/** The configured environments that build server-consumed output. */
export function serverEnvironmentNames(
  environments: Readonly<Record<string, EnvironmentOptionsLike | undefined>>,
): string[] {
  return Object.keys(environments).filter(
    (name) => name !== "client" && environments[name]?.consumer !== "client",
  );
}

/**
 * The environment of @cloudflare/vite-plugin's entry Worker, read from the
 * configured environments once every plugin's `config` hook has run. Auxiliary
 * Workers are server environments too, so a Pages Router build, which has no
 * fixed `rsc` environment, uses this to keep vinext's entries out of them.
 *
 * - 1.x names every environment after its Worker, and sets `build.manifest`
 *   to `true` for the entry Worker and `false` for auxiliary Workers.
 * - 2.x sets no manifest, names the entry Worker's environment `ssr` unless
 *   `viteEnvironment.name` says otherwise, and names auxiliary Workers'
 *   environments after their Workers.
 *
 * Returns `undefined` when there is no server environment, or when several
 * match neither rule (a custom `viteEnvironment.name` with 2.x).
 */
export function findCloudflareEntryWorkerEnvironment(
  environments: Readonly<Record<string, EnvironmentOptionsLike | undefined>>,
): string | undefined {
  const serverNames = serverEnvironmentNames(environments);
  if (serverNames.length <= 1) return serverNames[0];
  const withManifest = serverNames.filter((name) => environments[name]?.build?.manifest === true);
  if (withManifest.length === 1) return withManifest[0];
  return serverNames.includes("ssr") ? "ssr" : undefined;
}
