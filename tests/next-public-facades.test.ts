/**
 * `next/*` resolves to a public facade that exports exactly what Next.js
 * 16.4.6's entry exports at runtime, for an ESM import and for `require()`
 * (test/e2e/app-dir/app-esm-js, "should preserve ... API exports for ESM
 * and CommonJS imports"). The shims export vinext's internals too
 * (`_registerStateAccessors`, `getNavigationContext`, ...), which leaked into
 * both forms when `next/*` resolved to them.
 *
 * Each entry is resolved the way an app's import is, through vinext's
 * resolve.alias or its per-environment resolveId, and the module it reaches
 * is loaded and compared with Next.js's names.
 */
import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vite-plus/test";
import type { Plugin } from "vite-plus";
import vinext from "../packages/vinext/src/index.js";
import {
  nextCjsViewModule,
  nextCjsViewShape,
} from "../packages/vinext/src/plugins/next-cjs-views.js";
import { PAGES_FIXTURE_DIR, aliasEntriesToRecord } from "./helpers.js";

// packages/next/dist/shared/lib/constants.js (`0 && (module.exports = {...})`).
const NEXT_CONSTANTS = `APP_CLIENT_INTERNALS APP_PATHS_MANIFEST APP_PATH_ROUTES_MANIFEST
AdapterOutputType BARREL_OPTIMIZATION_PREFIX BLOCKED_PAGES BUILD_ID_FILE BUILD_MANIFEST
CLIENT_PUBLIC_FILES_PATH CLIENT_REFERENCE_MANIFEST CLIENT_STATIC_FILES_PATH
CLIENT_STATIC_FILES_RUNTIME_MAIN CLIENT_STATIC_FILES_RUNTIME_MAIN_APP
CLIENT_STATIC_FILES_RUNTIME_POLYFILLS CLIENT_STATIC_FILES_RUNTIME_POLYFILLS_SYMBOL
CLIENT_STATIC_FILES_RUNTIME_REACT_REFRESH CLIENT_STATIC_FILES_RUNTIME_WEBPACK COMPILER_INDEXES
COMPILER_NAMES CONFIG_FILES DEFAULT_RUNTIME_WEBPACK DEFAULT_SANS_SERIF_FONT DEFAULT_SERIF_FONT
DEV_CLIENT_MIDDLEWARE_MANIFEST DEV_CLIENT_PAGES_MANIFEST DYNAMIC_CSS_MANIFEST EDGE_RUNTIME_WEBPACK
EDGE_UNSUPPORTED_NODE_APIS EXPORT_DETAIL EXPORT_MARKER FUNCTIONS_CONFIG_MANIFEST IMAGES_MANIFEST
INTERCEPTION_ROUTE_REWRITE_MANIFEST MIDDLEWARE_BUILD_MANIFEST MIDDLEWARE_MANIFEST
MIDDLEWARE_REACT_LOADABLE_MANIFEST MODERN_BROWSERSLIST_TARGET NEXT_BUILTIN_DOCUMENT
NEXT_FONT_MANIFEST PAGES_MANIFEST PHASE_ANALYZE PHASE_DEVELOPMENT_SERVER PHASE_EXPORT PHASE_INFO
PHASE_PRODUCTION_BUILD PHASE_PRODUCTION_SERVER PHASE_TEST PREFETCH_HINTS PRERENDER_MANIFEST
PREVIEW_PROPS_MANIFEST REACT_LOADABLE_MANIFEST REQUEST_INSIGHTS_DEV_ENDPOINT ROUTES_MANIFEST
RSC_MODULE_TYPES SERVER_DIRECTORY SERVER_FILES_MANIFEST SERVER_PROPS_ID SERVER_REFERENCE_MANIFEST
STATIC_PROPS_ID STATIC_STATUS_PAGES STRING_LITERAL_DROP_BUNDLE SUBRESOURCE_INTEGRITY_MANIFEST
SYSTEM_ENTRYPOINTS TRACE_OUTPUT_VERSION TURBOPACK_CLIENT_BUILD_MANIFEST
TURBOPACK_CLIENT_MIDDLEWARE_MANIFEST TURBO_TRACE_DEFAULT_MEMORY_LIMIT UNDERSCORE_GLOBAL_ERROR_ROUTE
UNDERSCORE_GLOBAL_ERROR_ROUTE_ENTRY UNDERSCORE_NOT_FOUND_ROUTE UNDERSCORE_NOT_FOUND_ROUTE_ENTRY`;

type EntryExpectation = {
  /** The named exports of Next.js's entry (packages/next/<entry>.js), sorted. */
  names: string[];
  /** Whether an ESM import's namespace has a default (Turbopack: module.exports). */
  esmDefault: boolean;
  /** Whether `require()` carries a `default` key. */
  cjsDefault: boolean;
};

const words = (list: string) => list.split(/\s+/).filter(Boolean).sort();

// The pages/SSR layer. `cjsDefault` follows each entry's CommonJS file: the
// compiled interop (a default becomes module.exports, its own `.default`), the
// exports object (`default` a key only when the module has one), or the
// hand-written objects of next/cache, next/headers and next/server.
const PUBLIC_ENTRIES: Record<string, EntryExpectation> = {
  app: { names: [], esmDefault: true, cjsDefault: true },
  cache: {
    names: words(`cacheLife cacheTag io navigation prefetch refresh revalidatePath revalidateTag
      unstable_cache unstable_cacheLife unstable_cacheTag unstable_noStore updateTag`),
    esmDefault: true,
    cjsDefault: false,
  },
  client: {
    names: words("emitter hydrate initialize router version"),
    esmDefault: true,
    cjsDefault: false,
  },
  "compat/router": { names: ["useRouter"], esmDefault: true, cjsDefault: false },
  constants: { names: words(NEXT_CONSTANTS), esmDefault: true, cjsDefault: false },
  document: { names: words("Head Html Main NextScript"), esmDefault: true, cjsDefault: true },
  dynamic: { names: ["noSSR"], esmDefault: true, cjsDefault: true },
  error: { names: ["catchError"], esmDefault: true, cjsDefault: true },
  form: { names: [], esmDefault: true, cjsDefault: true },
  head: { names: ["defaultHead"], esmDefault: true, cjsDefault: true },
  headers: { names: words("cookies draftMode headers"), esmDefault: true, cjsDefault: false },
  image: { names: ["getImageProps"], esmDefault: true, cjsDefault: true },
  "legacy/image": { names: [], esmDefault: true, cjsDefault: true },
  link: { names: ["useLinkStatus"], esmDefault: true, cjsDefault: true },
  navigation: {
    names: words(`ReadonlyURLSearchParams RedirectType ServerInsertedHTMLContext forbidden notFound
      permanentRedirect redirect unauthorized unstable_isUnrecognizedActionError unstable_rethrow
      useParams usePathname useRouter useSearchParams useSelectedLayoutSegment
      useSelectedLayoutSegments useServerInsertedHTML`),
    esmDefault: true,
    cjsDefault: false,
  },
  offline: {
    names: words("OfflineProvider dispatchOfflineChange useOffline"),
    esmDefault: true,
    cjsDefault: false,
  },
  og: { names: ["ImageResponse"], esmDefault: true, cjsDefault: false },
  router: {
    names: words("Router createRouter makePublicRouterInstance useRouter withRouter"),
    esmDefault: true,
    cjsDefault: true,
  },
  script: {
    names: words("handleClientScriptLoad initScriptLoader"),
    esmDefault: true,
    cjsDefault: true,
  },
  server: {
    names: words(`ImageResponse NextRequest NextResponse URLPattern after connection userAgent
      userAgentFromString`),
    esmDefault: true,
    cjsDefault: false,
  },
  "web-vitals": { names: ["useReportWebVitals"], esmDefault: true, cjsDefault: false },
};

// The react-server layer, where Next.js aliases next/navigation, next/error,
// next/dynamic and next/head (packages/next/src/build/create-compiler-aliases.ts:305-317)
// and next/script is a client reference (index.test.ts:115).
const REACT_SERVER_ENTRIES: Record<string, EntryExpectation> = {
  navigation: {
    names: words(`ReadonlyURLSearchParams RedirectType forbidden notFound permanentRedirect
      redirect unauthorized unstable_isUnrecognizedActionError unstable_rethrow`),
    esmDefault: false,
    cjsDefault: false,
  },
  error: { names: ["catchError"], esmDefault: false, cjsDefault: false },
  dynamic: { names: [], esmDefault: true, cjsDefault: true },
  head: { names: [], esmDefault: true, cjsDefault: true },
  script: { names: [], esmDefault: true, cjsDefault: true },
  // index.test.ts:115, "headers": "namespace-default": the hand-written
  // CommonJS object, so the namespace has a default and require() has none.
  headers: { names: words("cookies draftMode headers"), esmDefault: true, cjsDefault: false },
};

/** A Vite environment as the resolveId hook reads it: its name and conditions. */
type Layer = { name: string; config: { resolve: { conditions: string[] } } };

const SSR_LAYER: Layer = { name: "ssr", config: { resolve: { conditions: ["node"] } } };
// @vitejs/plugin-rsc's RSC environment: conditions ["react-server", ...].
const REACT_SERVER_LAYER: Layer = {
  name: "rsc",
  config: { resolve: { conditions: ["react-server", "node"] } },
};
// A Pages-only Workers build names its server environment "rsc", without
// plugin-rsc or the react-server condition, and renders Pages there.
const PAGES_WORKER_LAYER: Layer = {
  name: "rsc",
  config: { resolve: { conditions: ["workerd", "worker"] } },
};

type ResolveIdHook = {
  handler: (
    this: { environment: Layer; resolve: (id: string) => Promise<{ id: string }> },
    id: string,
  ) => unknown;
};

async function getResolution() {
  const plugins = vinext() as Plugin[];
  const configPlugin = plugins.find((plugin) => plugin.name === "vinext:config");
  if (!configPlugin?.config || !configPlugin.resolveId) {
    throw new Error("vinext:config plugin not found");
  }
  const configHook = (
    typeof configPlugin.config === "function" ? configPlugin.config : configPlugin.config.handler
  ) as (config: { root: string }, env: { mode: string; command: string }) => Promise<any>;
  const result = await configHook(
    { root: PAGES_FIXTURE_DIR },
    { mode: "development", command: "serve" },
  );
  const aliases = aliasEntriesToRecord(result?.resolve?.alias);
  const resolveId = configPlugin.resolveId as ResolveIdHook;

  /** The file `next/<entry>` reaches in an environment. */
  return async (entry: string, environment: Layer): Promise<string> => {
    const target = aliases[`next/${entry}`];
    if (target !== undefined) {
      const file = ["", ".ts", ".tsx"].map((ext) => target + ext).find((f) => isFile(f));
      if (!file) throw new Error(`No module behind the next/${entry} alias: ${target}`);
      return file;
    }
    const resolved = (await resolveId.handler.call(
      { environment, resolve: async (id) => ({ id }) },
      `next/${entry}`,
    )) as { id: string } | undefined;
    if (!resolved) throw new Error(`next/${entry} did not resolve in ${environment.name}`);
    return resolved.id;
  };
}

function isFile(file: string): boolean {
  return fs.existsSync(file) && fs.statSync(file).isFile();
}

/** Runs the CommonJS view module of `entry` against its namespace. */
function requireView(entry: string, ns: object, reactServer: boolean): Record<string, unknown> {
  const code = nextCjsViewModule(entry, nextCjsViewShape(entry, reactServer));
  const body = code
    .replace(/^import \* as ns from "[^"]+";\n/, "")
    .replace(/export default view;\n$/, "return view;");
  const run = vm.runInThisContext(`(function (ns) {\n${body}\n})`) as (
    ns: object,
  ) => Record<string, unknown>;
  return run(ns);
}

function namedKeys(value: object): string[] {
  return Object.keys(value)
    .filter((key) => key !== "default")
    .sort();
}

describe("public next/* facades", () => {
  for (const [title, layer, entries] of [
    ["ssr layer", SSR_LAYER, PUBLIC_ENTRIES],
    ["react-server layer", REACT_SERVER_LAYER, REACT_SERVER_ENTRIES],
    ["Pages-only Workers server (named rsc)", PAGES_WORKER_LAYER, PUBLIC_ENTRIES],
  ] as const) {
    describe(title, () => {
      for (const [entry, expected] of Object.entries(entries)) {
        it(`next/${entry} exports Next.js's names, as ESM and CommonJS`, async () => {
          const resolve = await getResolution();
          const file = await resolve(entry, layer);
          const ns = (await import(file)) as Record<string, unknown>;

          expect(namedKeys(ns)).toEqual(expected.names);
          expect(ns.default !== undefined).toBe(expected.esmDefault);

          const reactServer = layer === REACT_SERVER_LAYER;
          const view = requireView(entry, ns, reactServer);
          // Under the interop the view is the default itself (a component, or
          // the Pages singleton router), whose own fields are not exports:
          // compare the keys it took from the namespace.
          const viewNames =
            view === ns.default
              ? namedKeys(view).filter((key) => Object.hasOwn(ns, key))
              : namedKeys(view);
          expect(viewNames).toEqual(expected.names);
          for (const name of expected.names) expect(view[name]).toBe(ns[name]);
          expect("default" in view).toBe(expected.cjsDefault);
        });
      }
    });
  }

  it("picks the react-server facades by the layer's condition, not its name", async () => {
    const resolve = await getResolution();
    for (const entry of Object.keys(REACT_SERVER_ENTRIES)) {
      expect(await resolve(entry, SSR_LAYER)).not.toMatch(/\.react-server\.ts$/);
      expect(await resolve(entry, PAGES_WORKER_LAYER)).not.toMatch(/\.react-server\.ts$/);
      expect(await resolve(entry, REACT_SERVER_LAYER)).toMatch(
        entry === "headers" ? /[\\/]next[\\/]headers\.ts$/ : /\.react-server\.ts$/,
      );
    }
  });
});
