// Ported from Next.js: packages/next/src/server/lib/router-utils/root-params-type-utils.ts
// and collectRootParamsFromLayouts() in route-types-utils.ts.
// https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/lib/router-utils/root-params-type-utils.ts
// https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/lib/router-utils/route-types-utils.ts

export type RootParamValueType = "string" | "string[]" | "undefined";

export type RootParamInfo = Set<RootParamValueType>;

/** How a layout route's dynamic segment reads at runtime. */
export type RootParamShape = "string" | "string[]" | "string[]?";

const ROOT_PARAM_VALUE_TYPES: readonly RootParamValueType[] = ["string", "string[]", "undefined"];

/**
 * Root params, as Next.js collects them from the layout routes: a root layout
 * is a layout with no other layout route above it (`/` is above every route),
 * and a param that is optional, or missing from one of the root layouts, can
 * be `undefined`.
 *
 * `layoutRoutes` maps each layout's URL route (route groups and slots
 * stripped, `[param]` syntax) to its params, in the order Next.js would see
 * them; the first layout of a route wins, as in createRouteTypesManifest().
 */
export function collectRootParamsFromLayouts(
  layoutRoutes: ReadonlyMap<string, ReadonlyMap<string, RootParamShape>>,
): Map<string, RootParamInfo> {
  const routes = [...layoutRoutes.keys()];
  const rootLayoutRoutes = routes.filter(
    (route) =>
      !routes.some((other) => other !== route && (other === "/" || route.startsWith(other + "/"))),
  );

  const rootParams = new Map<string, RootParamInfo>();
  for (const route of rootLayoutRoutes) {
    for (const [name, shape] of layoutRoutes.get(route) ?? []) {
      const info = rootParams.get(name) ?? new Set<RootParamValueType>();
      info.add(shape === "string" ? "string" : "string[]");
      if (shape === "string[]?") info.add("undefined");
      rootParams.set(name, info);
    }
  }

  // Any param missing from a root layout can be undefined.
  for (const [name, info] of rootParams) {
    if (rootLayoutRoutes.some((route) => !layoutRoutes.get(route)?.has(name))) {
      info.add("undefined");
    }
  }

  return rootParams;
}

/**
 * The `.next/types/root-params.d.ts` Next.js writes: a `next/root-params`
 * module with an async getter per root param, or an empty module when the
 * app has none. Next.js's own `next/root-params.d.ts` is a bare
 * `declare module 'next/root-params'`, so without this file every getter is
 * `any`.
 */
export function generateRootParamsTypes(rootParams: ReadonlyMap<string, RootParamInfo>): string {
  if (rootParams.size === 0) {
    return `// Type definitions for Next.js root params (next/root-params)\n// No root params detected.\nexport {}\n`;
  }

  const exports = [...rootParams.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([paramName, info]) => `  export function ${paramName}(): ${returnType(info)}`);

  return `// Type definitions for Next.js root params (next/root-params)

declare module 'next/root-params' {
${exports.join("\n")}
}
`;
}

function returnType(valueTypes: RootParamInfo): string {
  return `Promise<${ROOT_PARAM_VALUE_TYPES.filter((type) => valueTypes.has(type)).join(" | ")}>`;
}
