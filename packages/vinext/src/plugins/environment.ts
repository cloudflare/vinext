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
