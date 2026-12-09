import fs from "node:fs";
import path from "pathslash";
import { readExternalNextShimsManifests } from "../server/external-next-shims.js";

/** The Nitro options this integration reads and updates. */
export type NitroExternalNextShimsOptions = {
  dev?: boolean;
  plugins?: string[];
  virtual?: Record<string, string | (() => string)>;
};

const NITRO_EXTERNAL_NEXT_SHIMS_PLUGIN = "#vinext/nitro-external-next-shims";

/**
 * Nitro's runtime plugin source: installs the resolution hooks of
 * server/external-next-shims.ts for the specifiers vinext's server builds
 * recorded.
 */
export function createNitroExternalNextShimsPluginSource(
  runtimeModule: string,
  manifest: Record<string, readonly string[]>,
): string {
  return [
    `import { registerExternalNextShims } from ${JSON.stringify(runtimeModule)};`,
    `const manifest = ${JSON.stringify(manifest)};`,
    "export default function vinextExternalNextShims() {",
    "  registerExternalNextShims(manifest);",
    "}",
    "",
  ].join("\n");
}

/**
 * Give a Nitro server on Node vinext's `next/*` mapping for server externals
 * before it links vinext's server output.
 *
 * Nitro builds each Vite server environment as a service into
 * `<buildDir>/vite/services/<name>` (nitro/dist/_build/vite.env.mjs,
 * `createServiceEnvironment`) and its server imports a service's entry only
 * on the first request to it (nitro/dist/vite.mjs, `prodSetup`:
 * `lazyService(() => import(entry))`). Its runtime plugins run before that,
 * when the app starts (`initNitroPlugins` in the generated
 * `#nitro/virtual/app`, nitro/dist/_build/common.mjs). So a runtime plugin
 * registers the hooks first, and a server external the service entry imports
 * statically resolves its `next/*` to the shims when the entry links, which
 * the registry module inside the entry would be too late for. `buildDir` is
 * Nitro's, resolved.
 *
 * The plugin source is built when Nitro bundles the server, after the
 * services' builds wrote their manifests. Returns whether it is registered.
 */
export function registerNitroExternalNextShims(
  options: NitroExternalNextShimsOptions,
  runtimeModule: string,
  buildDir: string | undefined,
): boolean {
  if (options.dev || !buildDir) return false;
  const servicesDir = path.join(buildDir, "vite/services");

  options.virtual ??= {};
  options.virtual[NITRO_EXTERNAL_NEXT_SHIMS_PLUGIN] = () => {
    const serviceDirs = fs.existsSync(servicesDir)
      ? fs
          .readdirSync(servicesDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => path.join(servicesDir, entry.name))
          .sort()
      : [];
    return createNitroExternalNextShimsPluginSource(
      runtimeModule,
      readExternalNextShimsManifests(serviceDirs),
    );
  };
  options.plugins ??= [];
  if (!options.plugins.includes(NITRO_EXTERNAL_NEXT_SHIMS_PLUGIN)) {
    options.plugins.push(NITRO_EXTERNAL_NEXT_SHIMS_PLUGIN);
  }
  return true;
}
