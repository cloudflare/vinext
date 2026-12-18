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
 * build, from the entry Worker's documented `viteEnvironment.name`:
 *
 * - `rsc`, when the build uses the layout vinext documents for the App Router,
 *   `cloudflare({ viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] } })`.
 *   A Pages Router build has no `rsc` environment of its own, so `rsc` is the
 *   Worker and `ssr` only its child;
 * - otherwise `ssr`, from `cloudflare({ viteEnvironment: { name: "ssr" } })`
 *   (what `vinext init` writes for the Pages Router).
 *
 * Auxiliary Workers' environments are named after their Workers, so they keep
 * only their own code. Returns `undefined` when there is neither: vinext then
 * can't tell the entry Worker from auxiliary Workers without guessing, and
 * keeps adding its server output to every server environment.
 */
export function findPagesCloudflareServerEnvironment(
  environments: Readonly<Record<string, EnvironmentOptionsLike | undefined>>,
): string | undefined {
  const serverNames = serverEnvironmentNames(environments);
  return ["rsc", "ssr"].find((name) => serverNames.includes(name));
}
