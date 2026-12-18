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
 * The environment that bundles the Pages Router's server in a Cloudflare
 * build: `ssr`, which the entry Worker gets from the documented
 * `cloudflare({ viteEnvironment: { name: "ssr" } })` (what `vinext init`
 * writes), as the App Router's is `rsc`. Auxiliary Workers' environments are
 * named after their Workers, so they keep only their own code.
 *
 * Returns `undefined` when there is no `ssr` environment: vinext then can't
 * tell the entry Worker from auxiliary Workers without guessing, and keeps
 * adding its server output to every server environment.
 */
export function findPagesCloudflareServerEnvironment(
  environments: Readonly<Record<string, EnvironmentOptionsLike | undefined>>,
): string | undefined {
  return serverEnvironmentNames(environments).includes("ssr") ? "ssr" : undefined;
}
