import type { Plugin } from "vite";

// Vite runs these on the top-level plugin only, and warns when a plugin
// returned from `applyToEnvironment` defines them.
const TOP_LEVEL_ONLY_HOOKS = ["config", "configEnvironment", "configResolved", "configureServer"];

/**
 * The plugin an environment gets from `applyToEnvironment` when some of its
 * hooks never act there: the same hooks and state without those. A hook that
 * isn't registered isn't called, while one that returns early still costs a
 * call into JS (and Vite's per-call option wrapping) for every module or
 * import of the build.
 */
export function withoutPluginHooks(plugin: Plugin, hooks: readonly (keyof Plugin)[]): Plugin {
  const environmentPlugin: Plugin = { ...plugin };
  for (const hook of [...hooks, ...TOP_LEVEL_ONLY_HOOKS, "applyToEnvironment"]) {
    Reflect.deleteProperty(environmentPlugin, hook);
  }
  return environmentPlugin;
}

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

type ResolveConditionsEnvironment = {
  config?: {
    resolve?: {
      conditions?: readonly string[];
    };
  };
};

/**
 * Whether a Vite environment compiles the react-server layer: it resolves
 * with the "react-server" condition, which @vitejs/plugin-rsc sets on the App
 * Router's RSC environment. Next.js picks its react-server aliases by that
 * layer (packages/next/src/build/create-compiler-aliases.ts:305-317), not by
 * a name: a Pages-only Workers build names its server environment "rsc" too,
 * without plugin-rsc or the condition, and renders Pages there.
 */
export function isReactServerEnvironment(
  environment: ResolveConditionsEnvironment | undefined,
): boolean {
  return environment?.config?.resolve?.conditions?.includes("react-server") === true;
}
