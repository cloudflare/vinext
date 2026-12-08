import path from "pathslash";
import type { Plugin, ViteDevServer } from "vite";
import type { PluginApi } from "@vitejs/plugin-rsc";

const CLIENT_PACKAGE_PROXY_PREFIX = "\0virtual:vite-rsc/client-package-proxy/";
const RSC_ENVIRONMENT_NAME = "rsc";

type RscPluginWithApi = Plugin & {
  api?: PluginApi;
};

function hasClientPackageMeta(api: PluginApi | undefined, source: string): boolean {
  const metaMap = api?.manager.clientReferenceMetaMap;
  if (!metaMap) return false;
  return Object.values(metaMap).some((meta) => meta.packageSource === source);
}

/**
 * In dev, a `"use client"` module that the RSC environment imports through a
 * bare specifier (`next/link` resolving into `node_modules/vinext`) reaches
 * the browser as `\0virtual:vite-rsc/client-package-proxy/<specifier>`.
 * @vitejs/plugin-rsc builds that proxy from `clientReferenceMetaMap`, which
 * only holds the package once the RSC environment has transformed it. A
 * browser that asks first (a tab left open across a dev-server restart, whose
 * reload fetches modules before any render) makes the upstream loader read
 * `.exportNames` of `undefined` and answer 500.
 *
 * This loader runs before plugin-rsc's. On a miss it resolves the specifier
 * in the RSC environment the way plugin-rsc's own `resolveId` does (from the
 * root, which records the package source) and transforms the module, which
 * registers its client reference. Then it returns null so plugin-rsc builds
 * the proxy as usual. plugin-rsc recovers a cold server reference the same
 * way, in its `rsc:reference-validation` loader.
 * https://github.com/vitejs/vite-plugin-react/issues/1207
 */
export function createRscClientPackageProxyRecoveryPlugin(): Plugin {
  let rscApi: PluginApi | undefined;
  let devServer: ViteDevServer | undefined;

  return {
    name: "vinext:rsc-client-package-proxy-recovery",
    enforce: "pre",
    apply(_config, env) {
      return env.command === "serve" && env.isPreview !== true;
    },
    configResolved(config) {
      rscApi = (
        config.plugins.find((plugin) => plugin.name === "rsc:minimal") as
          | RscPluginWithApi
          | undefined
      )?.api;
    },
    configureServer(server) {
      devServer = server;
    },
    load: {
      // oxlint-disable-next-line no-control-regex -- null byte prefix is intentional (Vite virtual module convention)
      filter: { id: /^\u0000virtual:vite-rsc\/client-package-proxy\// },
      async handler(id) {
        if (!id.startsWith(CLIENT_PACKAGE_PROXY_PREFIX)) return null;
        const source = id.slice(CLIENT_PACKAGE_PROXY_PREFIX.length);
        if (!source || hasClientPackageMeta(rscApi, source)) return null;

        const rscEnvironment = devServer?.environments[RSC_ENVIRONMENT_NAME];
        if (!rscEnvironment) return null;

        try {
          const rootImporter = path.join(rscEnvironment.config.root, "index.html");
          const resolved = await rscEnvironment.pluginContainer.resolveId(source, rootImporter);
          if (resolved && !resolved.external) {
            await rscEnvironment.transformRequest(resolved.id);
          }
        } catch {
          // Leave the error to plugin-rsc's loader, which names the module.
        }
        return null;
      },
    },
  };
}
