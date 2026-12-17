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

type BundlerOptionsLike = { input?: unknown } | null;

type EnvironmentOptionsLike = {
  consumer?: string;
  build?: {
    manifest?: unknown;
    rolldownOptions?: BundlerOptionsLike;
    rollupOptions?: BundlerOptionsLike;
  } | null;
};

/** @cloudflare/vite-plugin's Worker entry module (`VIRTUAL_WORKER_ENTRY`). */
const CLOUDFLARE_WORKER_ENTRY = "virtual:cloudflare/worker-entry";

/**
 * Whether the environment builds a Cloudflare Worker: both plugin versions set
 * `{ index: "virtual:cloudflare/worker-entry" }` as a Worker environment's input.
 */
function hasCloudflareWorkerEntryInput(environment: EnvironmentOptionsLike | undefined): boolean {
  const build = environment?.build;
  const input = build?.rolldownOptions?.input ?? build?.rollupOptions?.input;
  return (
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    (input as Record<string, unknown>).index === CLOUDFLARE_WORKER_ENTRY
  );
}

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
 * Both versions give each Worker's own environment
 * `{ index: "virtual:cloudflare/worker-entry" }` as its build input;
 * `childEnvironments` and environments the plugin didn't create (even with an
 * input of their own) don't have it, so only environments with that input are
 * candidates. The manifest flags are trusted only in the full 1.x pattern
 * (every candidate has a boolean, exactly one `true`), and only when they
 * don't point away from an `ssr` candidate: with 2.x, a user can set
 * `environments.<name>.build.manifest` on any Worker environment, the `ssr`
 * entry Worker included.
 *
 * Returns `undefined` when there is no server environment, when several
 * match neither rule (a custom `viteEnvironment.name` with 2.x), or when the
 * manifest flags pick a Worker other than an `ssr` candidate.
 */
export function findCloudflareEntryWorkerEnvironment(
  environments: Readonly<Record<string, EnvironmentOptionsLike | undefined>>,
): string | undefined {
  const serverNames = serverEnvironmentNames(environments);
  if (serverNames.length <= 1) return serverNames[0];
  const workerNames = serverNames.filter((name) =>
    hasCloudflareWorkerEntryInput(environments[name]),
  );
  const candidates = workerNames.length > 0 ? workerNames : serverNames;
  if (candidates.length === 1) return candidates[0];
  const hasSsr = candidates.includes("ssr");
  const manifests = candidates.map((name) => environments[name]?.build?.manifest);
  if (
    manifests.every((manifest) => typeof manifest === "boolean") &&
    manifests.filter((manifest) => manifest === true).length === 1
  ) {
    const manifestEntry = candidates[manifests.indexOf(true)];
    // 2.x merges user `build.manifest` overrides into its Worker
    // environments, so the 1.x pattern can also come from a 2.x build whose
    // entry is `ssr`. When the two rules disagree, neither can be trusted.
    return hasSsr && manifestEntry !== "ssr" ? undefined : manifestEntry;
  }
  return hasSsr ? "ssr" : undefined;
}
