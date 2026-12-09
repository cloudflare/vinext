/**
 * Behavioral tests for the App Router entry-template code generators.
 *
 * Tests focus on observable behavior (structured API outputs and error paths),
 * not on the textual shape of the generated code.
 */
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import vm from "node:vm";
import { toSlash } from "pathslash";
import { parseAst } from "vite";
import { describe, it, expect, vi } from "vite-plus/test";
import {
  generateBrowserEntry,
  generateBrowserRouteManifestModule,
  toClientRouterFilterInterceptPrefixes,
  toLinkPrefetchRoute,
  toLinkPrefetchRoutes,
} from "../packages/vinext/src/entries/app-browser-entry.js";
import {
  appLayoutRouteMissFiles,
  buildAppRscManifestCode,
  rootBoundaryFiles,
  rootBoundaryRouteFiles,
} from "../packages/vinext/src/entries/app-rsc-manifest.js";
import {
  classifyAppPageRouteStaticEligibility,
  isAppInterceptRenderedDynamically,
  isAppPageRouteRenderedDynamically,
  readAppInterceptInstantConfig,
  readAppInterceptPrefetchHints,
  readAppPageRouteHasPartialPrefetching,
  readAppPageRouteInstantConfig,
  readAppPageRoutePrefetchHints,
} from "../packages/vinext/src/build/app-page-static-eligibility.js";
import {
  generateAppRequestRscEntry,
  generateAppResponseRscEntry,
  generateRscEntry,
} from "../packages/vinext/src/entries/app-rsc-entry.js";
import { generateClientEntry } from "../packages/vinext/src/entries/pages-client-entry.js";
import {
  generatePagesRequestEntry,
  generatePagesResponseEntry,
  generateServerEntry,
} from "../packages/vinext/src/entries/pages-server-entry.js";
import { resolveNextConfig } from "../packages/vinext/src/config/next-config.js";
import {
  buildAppRouteGraph,
  type RouteManifest,
  type RouteManifestInterception,
} from "../packages/vinext/src/routing/app-route-graph.js";
import {
  decodeBrowserRouteManifest,
  type BrowserRouteManifestWire,
} from "../packages/vinext/src/routing/browser-route-manifest.js";
import { createValidFileMatcher } from "../packages/vinext/src/routing/file-matcher.js";
import { hashRoutePatternParts } from "../packages/vinext/src/routing/hashed-route-patterns.js";
import { matchOptimisticRouteManifestRoute } from "../packages/vinext/src/server/app-optimistic-routing.js";
import type { AppRoute } from "../packages/vinext/src/routing/app-router.js";
import type { MetadataFileRoute } from "../packages/vinext/src/server/metadata-routes.js";
import { createPagesDevHydrationScript } from "../packages/vinext/src/server/pages-dev-hydration.js";
import {
  loadMdxEsmReader,
  pageExtensionsIncludeMdx,
} from "../packages/vinext/src/utils/mdx-scan.js";

// ── Minimal App Router route fixtures ─────────────────────────────────
// Use stable absolute paths so tests don't depend on the machine.
const minimalAppRoutes: AppRoute[] = [
  {
    pattern: "/",
    patternParts: [],
    pagePath: "/tmp/test/app/page.tsx",
    routePath: null,
    layouts: ["/tmp/test/app/layout.tsx"],
    templates: [],
    parallelSlots: [],
    loadingPath: null,
    errorPath: null,
    layoutErrorPaths: [null],
    notFoundPath: null,
    notFoundPaths: [null],
    forbiddenPaths: [null],
    forbiddenPath: null,
    unauthorizedPaths: [null],
    unauthorizedPath: null,
    routeSegments: [],
    templateTreePositions: [],
    layoutTreePositions: [0],
    isDynamic: false,
    params: [],
    siblingIntercepts: [],
  },
  {
    pattern: "/about",
    patternParts: ["about"],
    pagePath: "/tmp/test/app/about/page.tsx",
    routePath: null,
    layouts: ["/tmp/test/app/layout.tsx"],
    templates: [],
    parallelSlots: [],
    loadingPath: null,
    errorPath: null,
    layoutErrorPaths: [null],
    notFoundPath: null,
    notFoundPaths: [null],
    forbiddenPaths: [null],
    forbiddenPath: null,
    unauthorizedPaths: [null],
    unauthorizedPath: null,
    routeSegments: ["about"],
    templateTreePositions: [],
    layoutTreePositions: [0],
    isDynamic: false,
    params: [],
    siblingIntercepts: [],
  },
  {
    pattern: "/blog/:slug",
    patternParts: ["blog", ":slug"],
    pagePath: "/tmp/test/app/blog/[slug]/page.tsx",
    routePath: null,
    layouts: ["/tmp/test/app/layout.tsx", "/tmp/test/app/blog/[slug]/layout.tsx"],
    templates: [],
    parallelSlots: [],
    loadingPath: null,
    errorPath: null,
    layoutErrorPaths: [null, null],
    notFoundPath: null,
    notFoundPaths: [null, null],
    forbiddenPaths: [null, null],
    forbiddenPath: null,
    unauthorizedPaths: [null, null],
    unauthorizedPath: null,
    routeSegments: ["blog", ":slug"],
    templateTreePositions: [],
    layoutTreePositions: [0, 1],
    isDynamic: true,
    params: ["slug"],
    siblingIntercepts: [],
  },
  {
    pattern: "/dashboard",
    patternParts: ["dashboard"],
    pagePath: "/tmp/test/app/dashboard/page.tsx",
    routePath: null,
    layouts: ["/tmp/test/app/layout.tsx", "/tmp/test/app/dashboard/layout.tsx"],
    templates: ["/tmp/test/app/dashboard/template.tsx"],
    parallelSlots: [],
    loadingPath: "/tmp/test/app/dashboard/loading.tsx",
    errorPath: "/tmp/test/app/dashboard/error.tsx",
    layoutErrorPaths: [null, "/tmp/test/app/dashboard/error.tsx"],
    notFoundPath: "/tmp/test/app/dashboard/not-found.tsx",
    notFoundPaths: [null, "/tmp/test/app/dashboard/not-found.tsx"],
    forbiddenPaths: [null, "/tmp/test/app/dashboard/forbidden.tsx"],
    forbiddenPath: "/tmp/test/app/dashboard/forbidden.tsx",
    unauthorizedPaths: [null, "/tmp/test/app/dashboard/unauthorized.tsx"],
    unauthorizedPath: "/tmp/test/app/dashboard/unauthorized.tsx",
    routeSegments: ["dashboard"],
    templateTreePositions: [1],
    layoutTreePositions: [0, 1],
    isDynamic: false,
    params: [],
    siblingIntercepts: [],
  },
];

function readBrowserRouteManifestModule(code: string): BrowserRouteManifestWire {
  const literal = /^export default JSON\.parse\(("(?:[^"\\]|\\.)*")\);$/.exec(code)?.[1];
  expect(literal).toBeDefined();
  return JSON.parse(JSON.parse(literal!));
}

/** The browser read model, picked field by field from the full RouteManifest. */
function pickBrowserRouteManifest(routeManifest: RouteManifest) {
  const graph = routeManifest.segmentGraph;
  const pickMap = <Value, Picked>(
    map: ReadonlyMap<string, Value>,
    pick: (value: Value) => Picked,
  ): Map<string, Picked> => new Map(Array.from(map, ([key, value]) => [key, pick(value)]));
  const pickInterception = (interception: RouteManifestInterception) => ({
    id: interception.id,
    ...(interception.sourcePagePath === undefined
      ? {}
      : { sourcePagePath: interception.sourcePagePath }),
    sourcePatternParts: interception.sourcePatternParts,
    targetPatternParts: interception.targetPatternParts,
    slotId: interception.slotId,
    ownerLayoutId: interception.ownerLayoutId,
    targetRouteId: interception.targetRouteId,
  });
  return {
    graphVersion: routeManifest.graphVersion,
    segmentGraph: {
      routes: pickMap(graph.routes, (route) => ({
        id: route.id,
        patternParts: route.patternParts,
        treeSegments: route.treeSegments,
        isDynamic: route.isDynamic,
        paramNames: route.paramNames,
        rootBoundaryId: route.rootBoundaryId,
        pageId: route.pageId,
        layoutIds: route.layoutIds,
        slotIds: route.slotIds,
      })),
      layouts: pickMap(graph.layouts, (layout) => ({
        id: layout.id,
        patternParts: layout.patternParts,
        rootBoundaryId: layout.rootBoundaryId,
      })),
      slotBindings: pickMap(graph.slotBindings, (binding) => ({
        id: binding.id,
        routeId: binding.routeId,
        slotId: binding.slotId,
        ownerLayoutId: binding.ownerLayoutId,
        state: binding.state,
        routeSegments: binding.routeSegments,
        slotPatternParts: binding.slotPatternParts,
        slotParamNames: binding.slotParamNames,
      })),
      interceptions: pickMap(graph.interceptions, pickInterception),
      interceptionsBySlotId: pickMap(graph.interceptionsBySlotId, (interceptions) =>
        interceptions.map(pickInterception),
      ),
      rootBoundaries: pickMap(graph.rootBoundaries, (rootBoundary) => ({
        id: rootBoundary.id,
        treePath: rootBoundary.treePath,
      })),
    },
  };
}

// ── App Router manifest construction ─────────────────────────────────

describe("App Router generated manifest construction", () => {
  // Ported from cloudflare/vinext#2935 (@james-elicx).
  it("isolates edge route modules with an edge runtime module graph", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-app-route-runtime-"));
    const rootLayout = path.join(root, "app/layout.tsx");
    const rootNotFound = path.join(root, "app/not-found.tsx");
    const edgeLayout = path.join(root, "app/edge/layout.tsx");
    const sharedPage = path.join(root, "app/shared/page.tsx");
    fs.mkdirSync(path.dirname(edgeLayout), { recursive: true });
    fs.mkdirSync(path.dirname(sharedPage), { recursive: true });
    fs.writeFileSync(
      rootLayout,
      `export default function Layout({ children }) { return children }`,
    );
    fs.writeFileSync(rootNotFound, `export default function NotFound() { return null }`);
    fs.writeFileSync(
      edgeLayout,
      `export const runtime = "edge"; export { default } from "../layout"`,
    );
    fs.writeFileSync(
      sharedPage,
      `export default function Page() { return process.env.NEXT_RUNTIME }`,
    );

    const base = minimalAppRoutes[0]!;
    try {
      const manifest = buildAppRscManifestCode({
        routes: [
          {
            ...base,
            pattern: "/node",
            pagePath: sharedPage,
            layouts: [rootLayout],
            notFoundPath: rootNotFound,
            notFoundPaths: [rootNotFound],
          },
          {
            ...base,
            pattern: "/edge",
            pagePath: sharedPage,
            layouts: [rootLayout, edgeLayout],
            layoutErrorPaths: [null, null],
            notFoundPath: rootNotFound,
            notFoundPaths: [rootNotFound, null],
            forbiddenPaths: [null, null],
            unauthorizedPaths: [null, null],
            layoutTreePositions: [0, 1],
          },
        ],
      });
      const imports = manifest.imports.join("\n");
      expect(imports).toContain(`import(${JSON.stringify(sharedPage)})`);
      expect(imports).toContain(
        `import(${JSON.stringify(`${sharedPage}?__vinext_app_runtime=edge`)})`,
      );
      expect(imports).toContain(
        `import(${JSON.stringify(`${edgeLayout}?__vinext_app_runtime=edge`)})`,
      );
      expect(imports).toContain(
        `import(${JSON.stringify(`${rootLayout}?__vinext_app_runtime=edge`)})`,
      );
      expect(imports).toContain(
        `import(${JSON.stringify(`${rootNotFound}?__vinext_app_runtime=edge`)})`,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("registers the host React instance before the App Router browser runtime", () => {
    const code = generateBrowserEntry();
    const reactBootstrapIndex = code.indexOf("react-instance-bootstrap");
    const browserRuntimeIndex = code.indexOf("app-browser-entry");

    expect(reactBootstrapIndex).toBeGreaterThanOrEqual(0);
    expect(browserRuntimeIndex).toBeGreaterThanOrEqual(0);
    expect(reactBootstrapIndex).toBeLessThan(browserRuntimeIndex);
  });

  it("canonicalizes the address bar before the App Router browser runtime reads it", () => {
    const code = generateBrowserEntry();
    const canonicalLocationIndex = code.indexOf("canonical-location");
    const browserRuntimeIndex = code.indexOf("app-browser-entry");

    expect(canonicalLocationIndex).toBeGreaterThan(code.indexOf("react-instance-bootstrap"));
    expect(canonicalLocationIndex).toBeLessThan(browserRuntimeIndex);
  });

  it("embeds only client-safe rewrite data in the App browser entry", () => {
    const code = generateBrowserEntry([], [], {
      afterFiles: [
        {
          source: "/conditional",
          destination: "/about",
          has: [{ type: "query", key: "preview", value: "1" }],
        },
      ],
      beforeFiles: [
        {
          source: "/external",
          destination: "https://internal.example/proxy?token=external-destination-canary",
        },
        {
          source: "/header",
          destination: "/header-target-canary",
          has: [{ type: "header", key: "x-origin-auth", value: "header-secret-canary" }],
        },
      ],
      fallback: [
        {
          source: "/missing-cookie",
          destination: "/about",
          missing: [{ type: "cookie", key: "session", value: "missing-condition-canary" }],
        },
        {
          source: "/cookie",
          destination: "/cookie-target-canary",
          has: [{ type: "cookie", key: "internal-access", value: "cookie-secret-canary" }],
        },
      ],
    });

    expect(code).toContain('"source":"/conditional","destination":"/about"');
    expect(code).toContain('"has":[{"type":"query","key":"preview","value":"1"}]');
    expect(code).toContain('"requiresServerEvaluation":true');
    expect(code).not.toContain("internal.example");
    expect(code).not.toContain("external-destination-canary");
    expect(code).not.toContain("missing-condition-canary");
    expect(code).not.toContain("header-target-canary");
    expect(code).not.toContain("header-secret-canary");
    expect(code).not.toContain("cookie-target-canary");
    expect(code).not.toContain("cookie-secret-canary");
  });

  it("embeds i18n locales used by hybrid App and Pages route ownership", () => {
    const code = generateBrowserEntry([], [], undefined, {
      locales: ["en", "fr"],
      defaultLocale: "en",
      domains: [{ domain: "example.fr", defaultLocale: "fr", locales: ["fr"], http: true }],
    });

    expect(code).toContain('window.__VINEXT_LOCALES__ = ["en","fr"]');
    expect(code).toContain(
      'window.__VINEXT_CONFIG_DEFAULT_LOCALE__ = {"defaultLocale":"en","domains":[{"domain":"example.fr","defaultLocale":"fr","http":true}]}',
    );
  });

  it("embeds the Link auto-prefetch route manifest in the browser entry", () => {
    const code = generateBrowserEntry([
      ...minimalAppRoutes,
      {
        pattern: "/modal-host",
        patternParts: ["modal-host"],
        pagePath: null,
        routePath: null,
        layouts: ["/tmp/test/app/layout.tsx", "/tmp/test/app/modal-host/layout.tsx"],
        templates: [],
        parallelSlots: [
          {
            id: "slot:panel:/modal-host",
            key: "panel@modal-host/@panel",
            name: "panel",
            ownerDir: "/tmp/test/app/modal-host/@panel",
            ownerTreePath: "/modal-host",
            ownerTreePosition: 1,
            hasPage: true,
            pagePath: "/tmp/test/app/modal-host/@panel/slow/page.tsx",
            defaultPath: null,
            layoutPath: null,
            loadingPath: null,
            loadingPaths: ["/tmp/test/app/modal-host/@panel/slow/loading.tsx"],
            loadingTreePositions: [1],
            errorPath: null,
            interceptingRoutes: [],
            layoutIndex: 1,
            routeSegments: ["slow"],
          },
        ],
        loadingPath: null,
        errorPath: null,
        layoutErrorPaths: [null, null],
        notFoundPath: null,
        notFoundPaths: [null, null],
        forbiddenPaths: [null, null],
        forbiddenPath: null,
        unauthorizedPaths: [null, null],
        unauthorizedPath: null,
        routeSegments: ["modal-host"],
        templateTreePositions: [],
        layoutTreePositions: [0, 1],
        isDynamic: false,
        params: [],
        siblingIntercepts: [],
      },
      {
        pattern: "/docs/:slug",
        patternParts: ["docs", ":slug"],
        pagePath: "/tmp/test/app/docs/[slug]/page.tsx",
        routePath: null,
        layouts: ["/tmp/test/app/layout.tsx"],
        templates: [],
        parallelSlots: [],
        loadingPath: "/tmp/test/app/docs/[slug]/loading.tsx",
        errorPath: null,
        layoutErrorPaths: [null],
        notFoundPath: null,
        notFoundPaths: [null],
        forbiddenPaths: [null],
        forbiddenPath: null,
        unauthorizedPaths: [null],
        unauthorizedPath: null,
        routeSegments: ["docs", ":slug"],
        templateTreePositions: [],
        layoutTreePositions: [0],
        isDynamic: true,
        params: ["slug"],
        siblingIntercepts: [],
      },
      {
        pattern: "/teams/:team/dashboard",
        patternParts: ["teams", ":team", "dashboard"],
        pagePath: "/tmp/test/app/teams/[team]/dashboard/page.tsx",
        routePath: null,
        layouts: ["/tmp/test/app/layout.tsx", "/tmp/test/app/teams/[team]/layout.tsx"],
        templates: [],
        parallelSlots: [
          {
            id: "slot:analytics:/teams/:team/dashboard",
            key: "analytics:/tmp/test/app/teams/[team]/dashboard/@analytics",
            name: "analytics",
            ownerDir: "/tmp/test/app/teams/[team]/dashboard/@analytics",
            ownerTreePath: "/teams/:team/dashboard",
            hasPage: true,
            pagePath: "/tmp/test/app/teams/[team]/dashboard/@analytics/page.tsx",
            defaultPath: "/tmp/test/app/teams/[team]/dashboard/@analytics/default.tsx",
            layoutPath: null,
            loadingPath: null,
            errorPath: null,
            interceptingRoutes: [],
            layoutIndex: 1,
            routeSegments: ["teams", ":team", "dashboard", "@analytics"],
          },
        ],
        loadingPath: null,
        errorPath: null,
        layoutErrorPaths: [null, null],
        notFoundPath: null,
        notFoundPaths: [null, null],
        forbiddenPaths: [null, null],
        forbiddenPath: null,
        unauthorizedPaths: [null, null],
        unauthorizedPath: null,
        routeSegments: ["teams", ":team", "dashboard"],
        templateTreePositions: [],
        layoutTreePositions: [0, 1],
        isDynamic: true,
        params: ["team"],
        siblingIntercepts: [],
      },
      {
        pattern: "/api",
        patternParts: ["api"],
        pagePath: null,
        routePath: "/tmp/test/app/api/route.ts",
        layouts: [],
        templates: [],
        parallelSlots: [],
        loadingPath: null,
        errorPath: null,
        layoutErrorPaths: [],
        notFoundPath: null,
        notFoundPaths: [],
        forbiddenPaths: [],
        forbiddenPath: null,
        unauthorizedPaths: [],
        unauthorizedPath: null,
        routeSegments: ["api"],
        templateTreePositions: [],
        layoutTreePositions: [],
        isDynamic: false,
        params: [],
        siblingIntercepts: [],
      },
      {
        ...minimalAppRoutes[0],
        pattern: "/ancestor-loading/slow",
        patternParts: ["ancestor-loading", "slow"],
        pagePath: "/tmp/test/app/ancestor-loading/slow/page.tsx",
        loadingPath: null,
        loadingPaths: ["/tmp/test/app/ancestor-loading/loading.tsx"],
        loadingTreePositions: [1],
        routeSegments: ["ancestor-loading", "slow"],
      },
    ]);

    expect(code).toContain("window.__VINEXT_LINK_PREFETCH_ROUTES__ = ");
    expect(code).toContain(
      '{"canPrefetchLoadingShell":false,"patternParts":["about"],"isDynamic":false}',
    );
    expect(code).toContain(
      '{"canPrefetchLoadingShell":false,"patternParts":["blog",":slug"],"isDynamic":true}',
    );
    expect(code).toContain(
      '{"canPrefetchLoadingShell":true,"patternParts":["docs",":slug"],"isDynamic":true}',
    );
    expect(code).toContain(
      '{"canPrefetchLoadingShell":true,"patternParts":["ancestor-loading","slow"],"isDynamic":false}',
    );
    expect(code).toContain(
      '{"canPrefetchLoadingShell":false,"patternParts":["teams",":team","dashboard"],"isDynamic":true,"requiresDynamicNavigationRequest":true}',
    );
    expect(code).toContain(
      '{"canPrefetchLoadingShell":true,"patternParts":["modal-host"],"isDynamic":false}',
    );
    expect(code).not.toContain(
      '{"canPrefetchLoadingShell":false,"patternParts":["api"],"isDynamic":false}',
    );
  });

  it("advertises loading-shell prefetch for intercept-only loading boundaries", () => {
    const route = {
      ...minimalAppRoutes[0],
      pattern: "/slow-intercept/photo",
      patternParts: ["slow-intercept", "photo"],
      parallelSlots: [
        {
          id: "slot:modal:/slow-intercept",
          key: "modal@slow-intercept/@modal",
          name: "modal",
          ownerDir: "/tmp/test/app/slow-intercept/@modal",
          ownerTreePath: "/slow-intercept",
          ownerTreePosition: 1,
          hasPage: false,
          pagePath: null,
          defaultPath: "/tmp/test/app/slow-intercept/@modal/default.tsx",
          layoutPath: null,
          loadingPath: null,
          loadingPaths: [],
          loadingTreePositions: [],
          errorPath: null,
          interceptingRoutes: [
            {
              convention: ".",
              targetPattern: "/slow-intercept/photo",
              sourceMatchPattern: "/slow-intercept",
              pagePath: "/tmp/test/app/slow-intercept/@modal/(.)photo/page.tsx",
              layoutPaths: [],
              loadingPaths: ["/tmp/test/app/slow-intercept/@modal/(.)photo/loading.tsx"],
              loadingTreePositions: [1],
              params: [],
            },
          ],
          layoutIndex: 0,
          routeSegments: null,
        },
      ],
      routeSegments: ["slow-intercept", "photo"],
    } satisfies AppRoute;

    expect(toLinkPrefetchRoute(route).canPrefetchLoadingShell).toBe(true);
    expect(
      toLinkPrefetchRoute({
        ...route,
        pattern: "/slow-intercept",
        patternParts: ["slow-intercept"],
        routeSegments: ["slow-intercept"],
      }).canPrefetchLoadingShell,
    ).toBe(false);
  });

  it("does not advertise an already-shared root loading boundary for nested static routes", () => {
    const route = {
      ...minimalAppRoutes[0],
      pattern: "/static-page",
      patternParts: ["static-page"],
      routeSegments: ["static-page"],
      loadingPath: null,
      loadingPaths: ["/tmp/test/app/loading.tsx"],
      loadingTreePositions: [0],
    } satisfies AppRoute;

    expect(toLinkPrefetchRoute(route).canPrefetchLoadingShell).toBe(false);
  });

  it("advertises a parallel slot root loading boundary because it is not shared", () => {
    const route = {
      ...minimalAppRoutes[0],
      pattern: "/parallel",
      patternParts: ["parallel"],
      parallelSlots: [
        {
          id: "slot:modal:/parallel",
          key: "modal@parallel/@modal",
          name: "modal",
          ownerDir: "/tmp/test/app/parallel/@modal",
          ownerTreePath: "/parallel",
          ownerTreePosition: 1,
          hasPage: false,
          pagePath: null,
          defaultPath: "/tmp/test/app/parallel/@modal/default.tsx",
          layoutPath: null,
          loadingPath: null,
          loadingPaths: ["/tmp/test/app/parallel/@modal/loading.tsx"],
          loadingTreePositions: [0],
          errorPath: null,
          interceptingRoutes: [],
          layoutIndex: 0,
          routeSegments: null,
        },
      ],
      routeSegments: ["parallel"],
    } satisfies AppRoute;

    expect(toLinkPrefetchRoute(route).canPrefetchLoadingShell).toBe(true);
  });

  it("marks routes whose segment config rules out static generation as rendered dynamically", () => {
    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-link-prefetch-dynamic-"));
    try {
      const writeSource = (relativePath: string, code: string) => {
        const filePath = path.join(appDir, relativePath);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, code);
        return filePath;
      };
      const layoutPath = writeSource(
        "layout.tsx",
        "export default function Layout({ children }) { return children; }",
      );
      const pageRoute = (
        pattern: string,
        isDynamic: boolean,
        pageSource: string,
        layouts = [layoutPath],
      ): AppRoute => {
        const patternParts = pattern.split("/").filter(Boolean);
        const routeSegments = patternParts.map((part) =>
          part.startsWith(":") ? `[${part.slice(1)}]` : part,
        );
        return {
          ...minimalAppRoutes[0],
          pattern,
          patternParts,
          routeSegments,
          pagePath: writeSource(`${routeSegments.join("/")}/page.tsx`, pageSource),
          layouts,
          layoutTreePositions: layouts.map((_, index) => index),
          isDynamic,
          params: patternParts.filter((part) => part.startsWith(":")).map((part) => part.slice(1)),
        };
      };
      const page = "export default function Page() { return null; }";
      const accountLayoutPath = writeSource(
        "account/layout.tsx",
        "export const revalidate = 0;\nexport default function Layout({ children }) { return children; }",
      );
      const routes = [
        pageRoute("/settings", false, `export const dynamic = "force-dynamic";\n${page}`),
        pageRoute("/account", false, page, [layoutPath, accountLayoutPath]),
        pageRoute("/about", false, page),
        pageRoute("/products/:id", true, page),
        pageRoute(
          "/posts/:slug",
          true,
          `export function generateStaticParams() { return []; }\n${page}`,
        ),
      ];

      const prefetchRoutes = toLinkPrefetchRoutes(routes, {
        route: (route) => isAppPageRouteRenderedDynamically(route, null),
        intercept: () => false,
      });
      expect(
        prefetchRoutes.map(({ patternParts, rendersDynamically }) => [
          patternParts.join("/"),
          rendersDynamically,
        ]),
      ).toEqual([
        ["settings", true],
        ["account", true],
        ["about", undefined],
        ["products/:id", true],
        ["posts/:slug", undefined],
      ]);
      expect(toLinkPrefetchRoutes(routes).some((route) => route.rendersDynamically)).toBe(false);

      // A layout generator above the last dynamic segment makes the route SSG
      // only if it gives every param, which only running it tells.
      const langLayoutPath = writeSource(
        "[lang]/layout.tsx",
        "export function generateStaticParams() { return []; }\nexport default function Layout({ children }) { return children; }",
      );
      const langRoute = (pageSource: string) =>
        pageRoute("/:lang/:slug", true, pageSource, [layoutPath, langLayoutPath]);
      const staticParamsOnly = langRoute(`export const dynamicParams = false;\n${page}`);
      expect(classifyAppPageRouteStaticEligibility(staticParamsOnly, null)).toBe("every-param");
      expect(isAppPageRouteRenderedDynamically(staticParamsOnly, null)).toBe(true);
      // vinext never stores one whose parallel route slot exports a generator.
      const withSlotGenerator: AppRoute = {
        ...staticParamsOnly,
        parallelSlots: [
          {
            configLayoutPaths: [],
            defaultPath: null,
            layoutPath: writeSource(
              "@modal/layout.tsx",
              "export function generateStaticParams() { return []; }\nexport default function Layout({ children }) { return children; }",
            ),
            name: "modal",
            ownerTreePosition: 0,
            pagePath: writeSource("@modal/[lang]/[slug]/page.tsx", page),
            routeSegments: ["[lang]", "[slug]"],
          } as unknown as AppRoute["parallelSlots"][number],
        ],
      };
      expect(classifyAppPageRouteStaticEligibility(withSlotGenerator, null)).toBe("ineligible");
      expect(classifyAppPageRouteStaticEligibility(langRoute(page), null)).toBe("ineligible");

      // Segment configs are cached by source text: editing a shared layout
      // reclassifies every route below it, and the edit can be undone.
      const about = routes[2]!;
      expect(classifyAppPageRouteStaticEligibility(about, null)).toBe("eligible");
      const rootLayout = fs.readFileSync(layoutPath, "utf8");
      fs.writeFileSync(layoutPath, `export const dynamic = "force-dynamic";\n${rootLayout}`);
      expect(classifyAppPageRouteStaticEligibility(about, null)).toBe("ineligible");
      expect(isAppPageRouteRenderedDynamically(routes[0]!, null)).toBe(true);
      fs.writeFileSync(layoutPath, rootLayout);
      expect(classifyAppPageRouteStaticEligibility(about, null)).toBe("eligible");
    } finally {
      fs.rmSync(appDir, { force: true, recursive: true });
    }
  });

  it("records each route's unstable_instant config, parallel slots' and intercepts' included", async () => {
    const graph = await buildAppRouteGraph(
      path.resolve(import.meta.dirname, "fixtures/app-instant-config/app"),
      createValidFileMatcher(),
    );
    const prefetchRoutes = toLinkPrefetchRoutes(graph.routes, undefined, {
      route: (route) => readAppPageRouteInstantConfig(route, null),
      intercept: (intercept, layoutPaths) =>
        readAppInterceptInstantConfig(intercept, layoutPaths, null),
    });
    const instantByPattern = Object.fromEntries(
      prefetchRoutes.map((route) => [route.patternParts.join("/"), route.instant]),
    );
    expect(instantByPattern).toEqual({
      "": undefined,
      feed: undefined,
      "opted-out": undefined,
      "photos/:id": undefined,
      "runtime/:id": "runtime",
      slot: "runtime",
      static: "static",
    });
    // The intercepting page's config applies under its interception context.
    expect(
      prefetchRoutes.find((route) => route.patternParts.join("/") === "photos/:id")?.intercepts,
    ).toEqual([
      { instant: "static", sourcePatternParts: ["feed"], targetPatternParts: ["photos", ":id"] },
    ]);
  });

  // Next.js's `SubtreeHasPartialPrefetching` route tree hint
  // (vercel/next.js#94448, #94655): any segment's `prefetch = "partial"` opts
  // the route in, and the document's own route tree carries it.
  it("records which routes opt into Partial Prefetching", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-partial-prefetching-"));
    const appDir = path.join(tmpDir, "app");
    const page = "export default function Page() { return null; }\n";
    const layout = "export default function Layout({ children }) { return children; }\n";
    const write = (relativePath: string, source: string) => {
      fs.mkdirSync(path.dirname(path.join(appDir, relativePath)), { recursive: true });
      fs.writeFileSync(path.join(appDir, relativePath), source);
    };
    try {
      write("layout.tsx", layout);
      write("page.tsx", page);
      write("partial/page.tsx", `export const prefetch = "partial";\n${page}`);
      write("legacy/layout.tsx", `export const unstable_prefetch = "partial";\n${layout}`);
      write("legacy/page.tsx", page);
      write("slot/layout.tsx", layout);
      write("slot/page.tsx", page);
      write("slot/@panel/page.tsx", `export const prefetch = "partial";\n${page}`);
      write("auto/page.tsx", `export const prefetch = "auto";\n${page}`);
      const graph = await buildAppRouteGraph(appDir, createValidFileMatcher());
      const hasPartialPrefetching = (route: AppRoute) =>
        readAppPageRouteHasPartialPrefetching(route, null);
      const prefetchRoutes = toLinkPrefetchRoutes(
        graph.routes,
        undefined,
        undefined,
        hasPartialPrefetching,
      );
      expect(
        Object.fromEntries(
          prefetchRoutes.map((route) => [route.patternParts.join("/"), route.partialPrefetching]),
        ),
      ).toEqual({
        "": undefined,
        auto: undefined,
        legacy: true,
        partial: true,
        slot: true,
      });
      const entryCode = generateBrowserEntry(
        graph.routes,
        [],
        undefined,
        undefined,
        undefined,
        undefined,
        hasPartialPrefetching,
      );
      expect(entryCode).toContain('"partialPrefetching":true');
    } finally {
      fs.rmSync(tmpDir, { force: true, recursive: true });
    }
  });

  // Next.js's `PrefetchHint.PrefetchDisabled` (a segment's own
  // `prefetch = "force-disabled"`) and `SubtreeHasInstantFalse` (any segment's
  // `instant = false`) route tree hints.
  it("records which pages disable prefetching and which routes set instant = false", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-prefetch-hints-"));
    const appDir = path.join(tmpDir, "app");
    const page = "export default function Page() { return null; }\n";
    const layout = "export default function Layout({ children }) { return children; }\n";
    const write = (relativePath: string, source: string) => {
      fs.mkdirSync(path.dirname(path.join(appDir, relativePath)), { recursive: true });
      fs.writeFileSync(path.join(appDir, relativePath), source);
    };
    try {
      write("layout.tsx", layout);
      write("page.tsx", page);
      write("disabled/page.tsx", `export const prefetch = "force-disabled";\n${page}`);
      // A layout's opt-out is its own: the page below still prefetches.
      write("layout-disabled/layout.tsx", `export const prefetch = "force-disabled";\n${layout}`);
      write("layout-disabled/page.tsx", page);
      write("opted-out/layout.tsx", `export const instant = false;\n${layout}`);
      write("opted-out/page.tsx", page);
      write("slot/layout.tsx", layout);
      write("slot/page.tsx", page);
      write("slot/@panel/page.tsx", `export const instant = false;\n${page}`);
      write("feed/page.tsx", page);
      write("photos/[id]/page.tsx", page);
      write(
        "feed/(..)photos/[id]/page.tsx",
        `export const prefetch = "force-disabled";\nexport const instant = false;\n${page}`,
      );
      const graph = await buildAppRouteGraph(appDir, createValidFileMatcher());
      const prefetchHintsReader = {
        route: (route: AppRoute) => readAppPageRoutePrefetchHints(route, null),
        intercept: (
          intercept: AppRoute["siblingIntercepts"][number],
          layoutPaths: readonly string[],
        ) => readAppInterceptPrefetchHints(intercept, layoutPaths, null),
      };
      const prefetchRoutes = toLinkPrefetchRoutes(
        graph.routes,
        undefined,
        undefined,
        undefined,
        prefetchHintsReader,
      );
      expect(
        Object.fromEntries(
          prefetchRoutes.map((route) => [
            route.patternParts.join("/"),
            { prefetchDisabled: route.prefetchDisabled, instantFalse: route.instantFalse },
          ]),
        ),
      ).toEqual({
        "": { prefetchDisabled: undefined, instantFalse: undefined },
        disabled: { prefetchDisabled: true, instantFalse: undefined },
        feed: { prefetchDisabled: undefined, instantFalse: undefined },
        "layout-disabled": { prefetchDisabled: undefined, instantFalse: undefined },
        "opted-out": { prefetchDisabled: undefined, instantFalse: true },
        "photos/:id": { prefetchDisabled: undefined, instantFalse: undefined },
        slot: { prefetchDisabled: undefined, instantFalse: true },
      });
      expect(
        prefetchRoutes.find((route) => route.patternParts.join("/") === "photos/:id")?.intercepts,
      ).toEqual([
        {
          instantFalse: true,
          prefetchDisabled: true,
          sourcePatternParts: ["feed"],
          targetPatternParts: ["photos", ":id"],
        },
      ]);
      const entryCode = generateBrowserEntry(
        graph.routes,
        [],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        prefetchHintsReader,
      );
      expect(entryCode).toContain('"prefetchDisabled":true');
      expect(entryCode).toContain('"instantFalse":true');
    } finally {
      fs.rmSync(tmpDir, { force: true, recursive: true });
    }
  });

  it("reads an intercepting page's unstable_instant config from its own layouts only", () => {
    const appDir = path.resolve(import.meta.dirname, "fixtures/app-instant-config/app");
    const intercept = {
      convention: "..",
      targetPattern: "/photos/:id",
      sourceMatchPattern: "/feed",
      pagePath: path.join(appDir, "feed/@modal/(..)photos/[id]/page.tsx"),
      layoutPaths: [],
      loadingPaths: [],
      loadingTreePositions: [],
      params: ["id"],
    } satisfies AppRoute["siblingIntercepts"][number];
    // `runtime/layout.tsx` opts into runtime prefetches but isn't above the page.
    const layoutPaths = ["layout.tsx", "feed/layout.tsx", "runtime/layout.tsx"].map((file) =>
      path.join(appDir, file),
    );
    expect(readAppInterceptInstantConfig(intercept, layoutPaths, null)).toBe("static");
  });

  it("classifies each intercepting page as its own route for its target", async () => {
    // Next.js builds an intercepting page as its own route: `ƒ /feed/(..)photos/[id]`
    // without generateStaticParams, `●` with it, whatever its target is.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-intercept-classification-"));
    const appDir = path.join(tmpDir, "app");
    const page = "export default function Page() { return null; }\n";
    const gsp = `export function generateStaticParams() { return []; }\n${page}`;
    const forceDynamic = `export const dynamic = "force-dynamic";\n`;
    const write = (relativePath: string, source = page) => {
      fs.mkdirSync(path.dirname(path.join(appDir, relativePath)), { recursive: true });
      fs.writeFileSync(path.join(appDir, relativePath), source);
    };
    try {
      write("layout.tsx", "export default function Layout({ children }) { return children; }\n");
      write("feed/page.tsx");
      write("feed/@modal/default.tsx");
      write("feed/@modal/(..)photos/[id]/page.tsx");
      write("photos/[id]/page.tsx", gsp);
      write("feed/@modal/(..)posts/[id]/page.tsx", gsp);
      write("posts/[id]/page.tsx", `${forceDynamic}${page}`);
      write("feed/@modal/(..)tags/layout.tsx", `${forceDynamic}${page}`);
      write("feed/@modal/(..)tags/[id]/page.tsx", gsp);
      write("tags/[id]/page.tsx", gsp);
      write("feed/@modal/(.)[slug]/page.tsx");
      write("feed/[slug]/page.tsx", gsp);
      write("gallery/page.tsx");
      write("gallery/(.)items/[id]/page.tsx", `${forceDynamic}${page}`);
      write("gallery/items/[id]/page.tsx", gsp);
      // A static route that the `/photos/:id` intercept also matches.
      write("photos/featured/page.tsx");
      // A source route that renders dynamically.
      write("board/page.tsx", `${forceDynamic}${page}`);
      write("board/@modal/default.tsx");
      write("board/@modal/(..)cards/[id]/page.tsx", gsp);
      write("cards/[id]/page.tsx", gsp);
      // An intercept target that crosses a route at `/foo/crossed/x`.
      write("feed/@modal/(..)[name]/crossed/x/page.tsx");
      write("[name]/crossed/x/page.tsx", gsp);
      write("foo/[id]/x/page.tsx", gsp);
      // A slot owner whose default renders dynamically.
      write("deck/page.tsx");
      write("deck/default.tsx", `${forceDynamic}${page}`);
      write("deck/@modal/default.tsx");
      write("deck/@modal/(..)slides/[id]/page.tsx", gsp);
      write("slides/[id]/page.tsx", gsp);
      // A slot beside the intercepted one whose default renders dynamically.
      write("shelf/page.tsx");
      write("shelf/@aside/page.tsx");
      write("shelf/@aside/default.tsx", `${forceDynamic}${page}`);
      write("shelf/@modal/default.tsx");
      write("shelf/@modal/(..)books/[id]/page.tsx", gsp);
      write("books/[id]/page.tsx", gsp);
      // A slot owner whose default runs on the edge runtime.
      write("rack/page.tsx");
      write("rack/default.tsx", `export const runtime = "edge";\n${page}`);
      write("rack/@modal/default.tsx");
      write("rack/@modal/(..)crates/[id]/page.tsx", gsp);
      write("crates/[id]/page.tsx", gsp);
      // A slot whose default has generateStaticParams, beside an intercept
      // with a dynamic segment below the owner and none.
      write("tray/page.tsx");
      write("tray/@zone/page.tsx");
      write("tray/@zone/default.tsx", gsp);
      write("tray/@modal/default.tsx");
      write("tray/@modal/(..)cups/[id]/page.tsx");
      write("cups/[id]/page.tsx", gsp);
      // The same beside an intercept whose last dynamic segment is the owner's.
      write("vault/[vid]/page.tsx", gsp);
      write("vault/[vid]/@zone/page.tsx");
      write("vault/[vid]/@zone/default.tsx", gsp);
      write("vault/[vid]/@modal/default.tsx");
      write("vault/[vid]/@modal/(.)coins/page.tsx");
      write("vault/[vid]/coins/page.tsx", gsp);
      // A slot default whose `dynamic` the walk visits after the owner's.
      write("dock/page.tsx");
      write("dock/default.tsx", `export const dynamic = "force-static";\n${page}`);
      write("dock/@aside/page.tsx");
      write("dock/@aside/default.tsx", `export const dynamic = "auto";\n${page}`);
      write("dock/@modal/default.tsx");
      write("dock/@modal/(..)boats/[id]/page.tsx");
      write("boats/[id]/page.tsx", gsp);
      // A slot is a prop of the layout in its own folder; without one, Next.js
      // renders only `children` and the slot never renders.
      for (const owner of [
        "feed",
        "board",
        "deck",
        "shelf",
        "rack",
        "tray",
        "vault/[vid]",
        "dock",
      ]) {
        write(
          `${owner}/layout.tsx`,
          "export default function Layout({ children }) { return children; }\n",
        );
      }

      const graph = await buildAppRouteGraph(appDir, createValidFileMatcher());
      const classifier = {
        route: (route: AppRoute) => isAppPageRouteRenderedDynamically(route, null),
        intercept: (
          intercept: AppRoute["siblingIntercepts"][number],
          layoutPaths: readonly string[],
          slotDefaultPaths: readonly (string | null)[],
        ) => isAppInterceptRenderedDynamically(intercept, layoutPaths, null, slotDefaultPaths),
      };
      const byPattern = new Map(
        toLinkPrefetchRoutes(graph.routes, classifier).map((route) => [
          route.patternParts.join("/"),
          route,
        ]),
      );
      const summarize = (pattern: string) => {
        const route = byPattern.get(pattern);
        return [
          route?.rendersDynamically,
          route?.intercepts?.map((intercept) => [
            intercept.sourcePatternParts.join("/"),
            intercept.targetPatternParts.join("/"),
            intercept.rendersDynamically,
          ]),
        ];
      };
      expect(summarize("photos/:id")).toEqual([undefined, [["feed", "photos/:id", true]]]);
      expect(summarize("photos/featured")).toEqual([undefined, [["feed", "photos/:id", true]]]);
      expect(summarize("posts/:id")).toEqual([true, [["feed", "posts/:id", undefined]]]);
      expect(summarize("tags/:id")).toEqual([undefined, [["feed", "tags/:id", true]]]);
      expect(summarize("gallery/items/:id")).toEqual([
        undefined,
        [["gallery", "gallery/items/:id", true]],
      ]);
      // The marker folder's own dynamic segment counts.
      expect(summarize("feed/:slug")).toEqual([undefined, [["feed", "feed/:slug", true]]]);
      // The intercepted response also renders the dynamic source route's branches.
      expect(summarize("cards/:id")).toEqual([undefined, [["board", "cards/:id", true]]]);
      expect(summarize("foo/:id/x")).toEqual([undefined, [["feed", ":name/crossed/x", true]]]);
      // The intercepting route renders the owner's default in its children.
      expect(summarize("slides/:id")).toEqual([undefined, [["deck", "slides/:id", true]]]);
      expect(summarize("deck")).toEqual([undefined, undefined]);
      // And every other slot's default beside the intercept.
      expect(summarize("books/:id")).toEqual([undefined, [["shelf", "books/:id", true]]]);
      expect(summarize("shelf")).toEqual([undefined, undefined]);
      // Their runtime and generateStaticParams count too. Next.js walks the
      // tree breadth-first, so a default beside the slot comes before the
      // intercept's own deeper segments, and after the owner's.
      expect(summarize("crates/:id")).toEqual([undefined, [["rack", "crates/:id", true]]]);
      expect(summarize("cups/:id")).toEqual([undefined, [["tray", "cups/:id", true]]]);
      expect(summarize("vault/:vid/coins")).toEqual([
        undefined,
        [["vault/:vid", "vault/:vid/coins", undefined]],
      ]);
      // Next.js visits children before the other slots, and the last value
      // wins, so the other slot's default overrides the owner's.
      expect(summarize("boats/:id")).toEqual([undefined, [["dock", "boats/:id", true]]]);
      expect(summarize("feed")).toEqual([undefined, undefined]);
      expect(toLinkPrefetchRoutes(graph.routes).some((route) => route.intercepts)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { force: true, recursive: true });
    }
  });

  it("marks root-param routes for concrete route-tree prefetching", () => {
    // Ported from Next.js:
    // test/e2e/app-dir/segment-cache/vary-params/root-params-segment-prefetch.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/segment-cache/vary-params/root-params-segment-prefetch.test.ts
    const route = {
      ...minimalAppRoutes[0],
      pattern: "/:rootParam",
      patternParts: [":rootParam"],
      routeSegments: [":rootParam"],
      isDynamic: true,
      params: ["rootParam"],
      rootParamNames: ["rootParam"],
      loadingPath: "/tmp/test/app/[rootParam]/loading.tsx",
    } satisfies AppRoute;

    expect(toLinkPrefetchRoute(route)).toEqual(
      expect.objectContaining({
        canPrefetchLoadingShell: true,
        hasRootParams: true,
      }),
    );
  });

  it("advertises sibling-intercept loading only on the target route", () => {
    const sourceRoute = {
      ...minimalAppRoutes[0],
      pattern: "/feed",
      patternParts: ["feed"],
      routeSegments: ["feed"],
      siblingIntercepts: [
        {
          convention: ".",
          targetPattern: "/feed/photo/:photoId",
          sourceMatchPattern: "/feed",
          pagePath: "/tmp/test/app/feed/(.)photo/[photoId]/page.tsx",
          layoutPaths: [],
          loadingPaths: ["/tmp/test/app/feed/(.)photo/[photoId]/loading.tsx"],
          loadingTreePositions: [1],
          params: ["photoId"],
        },
      ],
    } satisfies AppRoute;
    const targetRoute = {
      ...minimalAppRoutes[0],
      pattern: "/feed/photo/:id",
      patternParts: ["feed", "photo", ":id"],
      routeSegments: ["feed", "photo", ":id"],
      isDynamic: true,
      params: ["id"],
    } satisfies AppRoute;
    const unrelatedRoute = {
      ...minimalAppRoutes[0],
      pattern: "/feed/video/:id",
      patternParts: ["feed", "video", ":id"],
      routeSegments: ["feed", "video", ":id"],
      isDynamic: true,
      params: ["id"],
    } satisfies AppRoute;

    const [source, target, unrelated] = toLinkPrefetchRoutes([
      sourceRoute,
      targetRoute,
      unrelatedRoute,
    ]);
    expect(source.canPrefetchLoadingShell).toBe(false);
    expect(target.canPrefetchLoadingShell).toBe(true);
    expect(unrelated.canPrefetchLoadingShell).toBe(false);
  });

  it("keeps the RouteManifest out of the browser entry, in its own module", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-browser-route-manifest-"));
    const appDir = path.join(tmpDir, "app");
    const writePage = (relativePath: string, source = "export default function Page() {}\n") => {
      fs.mkdirSync(path.dirname(path.join(appDir, relativePath)), { recursive: true });
      fs.writeFileSync(path.join(appDir, relativePath), source);
    };
    try {
      writePage("layout.tsx");
      writePage("page.tsx");
      writePage("(protected)/admin/layout.tsx");
      writePage("(protected)/admin/[id]/page.tsx");
      writePage("(protected)/admin/template.tsx");
      writePage("feed/layout.tsx");
      writePage("feed/page.tsx");
      writePage("feed/@modal/default.tsx");
      writePage("feed/@modal/(..)photos/[photoId]/page.tsx");
      writePage("photos/[photoId]/page.tsx");

      const graph = await buildAppRouteGraph(appDir, createValidFileMatcher());
      const entryCode = generateBrowserEntry(graph.routes);
      expect(entryCode).not.toContain("route:/");
      expect(entryCode).not.toContain(graph.routeManifest.graphVersion);

      const decoded = decodeBrowserRouteManifest(
        readBrowserRouteManifestModule(generateBrowserRouteManifestModule(graph.routeManifest)),
      );
      expect(decoded).toEqual(pickBrowserRouteManifest(graph.routeManifest));
      // Map equality ignores order, but the planner takes the first matching route.
      expect([...decoded.segmentGraph.routes.keys()]).toEqual([
        ...graph.routeManifest.segmentGraph.routes.keys(),
      ]);
      expect(decoded.segmentGraph.routes.get("route:/admin/:id")?.layoutIds).toEqual([
        "layout:/",
        "layout:/!KHByb3RlY3RlZCk/admin",
      ]);
      expect(decoded.segmentGraph.interceptionsBySlotId.size).toBe(1);
      expect([...decoded.segmentGraph.interceptions.values()][0]?.sourcePagePath).toBe(
        "/feed/@modal/(..)photos/[photoId]",
      );
      expect(generateBrowserRouteManifestModule(null)).toBe("export default null;");

      // A route id that is not `route:` plus its pattern travels explicitly.
      const [firstRouteId, firstRoute] = [...graph.routeManifest.segmentGraph.routes][0]!;
      const customRoutes = new Map(graph.routeManifest.segmentGraph.routes);
      customRoutes.set(firstRouteId, { ...firstRoute, id: "route:custom" });
      const customManifest: RouteManifest = {
        ...graph.routeManifest,
        segmentGraph: { ...graph.routeManifest.segmentGraph, routes: customRoutes },
      };
      expect(
        decodeBrowserRouteManifest(
          readBrowserRouteManifestModule(generateBrowserRouteManifestModule(customManifest)),
        ).segmentGraph.routes.has("route:custom"),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe("route handler paths on the client (issue #3624)", () => {
    const PAGE = "export default function Page() {}\n";
    const HANDLER = "export function GET() {}\n";

    const DEFAULT_FILES: Record<string, string> = {
      "layout.tsx": PAGE,
      "page.tsx": PAGE,
      // No page route can match these handlers' URLs.
      "api/status/route.ts": HANDLER,
      "api/items/[id]/route.ts": HANDLER,
      "feed.xml/route.ts": HANDLER,
      "blog/[slug]/page.tsx": PAGE,
      "blog/[slug]/comments/route.ts": HANDLER,
      // A required catch-all needs at least one segment, so it never sees `/docs`.
      "docs/route.ts": HANDLER,
      "docs/[...path]/page.tsx": PAGE,
      // Page routes that also match these handlers' URLs.
      "blog/rss/route.ts": HANDLER,
      "docs/search/route.ts": HANDLER,
      "shop/[[...path]]/page.tsx": PAGE,
      "shop/cart/route.ts": HANDLER,
      // Page routes that win every URL they share with these handlers.
      "pricing/enterprise/page.tsx": PAGE,
      "pricing/[plan]/route.ts": HANDLER,
      "reports/summary/page.tsx": PAGE,
      "reports/[...rest]/route.ts": HANDLER,
      // A static page subtree the optimistic trie never leaves, so the
      // catch-all page beside it never sees this handler's URL.
      "docs/guides/intro/page.tsx": PAGE,
      "docs/guides/private/route.ts": HANDLER,
      // Layouts only this omitted handler reaches, including a slot-local one.
      "internal-status/layout.tsx": PAGE,
      "internal-status/@modal/layout.tsx": PAGE,
      "internal-status/@modal/default.tsx": PAGE,
      "internal-status/route.ts": HANDLER,
    };

    async function withScannedApp(
      run: (graph: Awaited<ReturnType<typeof buildAppRouteGraph>>) => void,
      files: Record<string, string> = DEFAULT_FILES,
    ): Promise<void> {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-route-handler-exposure-"));
      const appDir = path.join(tmpDir, "app");
      for (const [relativePath, source] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(appDir, relativePath)), { recursive: true });
        fs.writeFileSync(path.join(appDir, relativePath), source);
      }
      try {
        run(await buildAppRouteGraph(appDir, createValidFileMatcher()));
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    function readLinkPrefetchRoutes(entryCode: string) {
      const json = /^window\.__VINEXT_LINK_PREFETCH_ROUTES__ = (.*);$/m.exec(entryCode)?.[1];
      expect(json).toBeDefined();
      return JSON.parse(json!) as { documentOnly?: true; patternParts: string[] }[];
    }

    function readAppRouteHandlers(entryCode: string) {
      const json = /^window\.__VINEXT_APP_ROUTE_HANDLERS__ = (.*);$/m.exec(entryCode)?.[1];
      expect(json).toBeDefined();
      return JSON.parse(json!) as { documentOnly?: true; patternParts: string[] }[];
    }

    const pagePatterns = [
      "/",
      "/blog/:slug",
      "/docs/:path+",
      "/docs/guides/intro",
      "/pricing/enterprise",
      "/reports/summary",
      "/shop/:path*",
    ];
    const handlerPatterns = [
      "/api/items/:id",
      "/api/status",
      "/blog/:slug/comments",
      "/blog/rss",
      "/docs",
      "/docs/guides/private",
      "/docs/search",
      "/feed.xml",
      "/internal-status",
      "/pricing/:plan",
      "/reports/:rest+",
      "/shop/cart",
    ];
    const toPattern = (route: { patternParts: readonly string[] }) =>
      `/${route.patternParts.join("/")}`;

    it("leaves every route handler out of the App-only Link prefetch manifest", async () => {
      await withScannedApp((graph) => {
        const entryCode = generateBrowserEntry(graph.routes);
        const routes = readLinkPrefetchRoutes(entryCode);
        expect(routes.filter((route) => route.documentOnly)).toEqual([]);
        expect(routes.map(toPattern).sort()).toEqual(pagePatterns);
        expect(readAppRouteHandlers(entryCode)).toEqual([]);
      });
    });

    it("ships hybrid App and Pages ownership every route handler with hashed static segments", async () => {
      await withScannedApp((graph) => {
        const entryCode = generateBrowserEntry(graph.routes, [
          { canPrefetchLoadingShell: false, isDynamic: true, patternParts: [":page"] },
        ]);
        expect(readLinkPrefetchRoutes(entryCode).map(toPattern).sort()).toEqual(pagePatterns);
        const handlers = readAppRouteHandlers(entryCode);
        expect(handlers.every((route) => route.documentOnly)).toBe(true);
        expect(handlers.map(toPattern).sort()).toEqual(
          handlerPatterns
            .map((pattern) =>
              toPattern({
                patternParts: hashRoutePatternParts(pattern.split("/").filter(Boolean)),
              }),
            )
            .sort(),
        );
        for (const segment of ["api", "comments", "feed.xml", "internal-status", "private"]) {
          expect(entryCode).not.toContain(segment);
        }
      });
    });

    it("ships only the route handlers the optimistic route trie needs in the route manifest", async () => {
      await withScannedApp((graph) => {
        const browserRouteManifest = decodeBrowserRouteManifest(
          readBrowserRouteManifestModule(generateBrowserRouteManifestModule(graph.routeManifest)),
        );
        const handlerRouteIds = new Set(
          [...graph.routeManifest.segmentGraph.routes.values()]
            .filter((route) => route.routeHandlerId !== null)
            .map((route) => route.id),
        );
        expect(handlerRouteIds.size).toBe(handlerPatterns.length);
        const browserHandlers = [...browserRouteManifest.segmentGraph.routes.values()]
          .filter((route) => handlerRouteIds.has(route.id))
          .map(toPattern)
          .sort();
        expect(browserHandlers).toEqual(["/blog/rss", "/docs/search", "/shop/cart"]);
        expect(
          [...browserRouteManifest.segmentGraph.routes.values()]
            .filter((route) => route.pageId !== null)
            .map(toPattern)
            .sort(),
        ).toEqual(pagePatterns);

        // The kept handlers stop the optimistic matcher from predicting the
        // page route they overlap; the dropped ones match nothing either way.
        const match = (href: string) =>
          matchOptimisticRouteManifestRoute({
            basePath: "",
            href,
            routeManifest: browserRouteManifest,
          })?.route.id ?? null;
        expect(match("/docs/search")).toBe("route:/docs/search");
        expect(match("/docs/intro")).toBe("route:/docs/:path+");
        expect(match("/blog/rss")).toBe("route:/blog/rss");
        expect(match("/shop/cart")).toBe("route:/shop/cart");
        expect(match("/api/status")).toBeNull();
        expect(match("/blog/hello/comments")).toBeNull();
        expect(match("/pricing/enterprise")).toBe("route:/pricing/enterprise");
        expect(match("/pricing/pro")).toBeNull();
        expect(match("/reports/summary")).toBe("route:/reports/summary");
        expect(match("/reports/2026/q3")).toBeNull();
        expect(match("/docs/guides/intro")).toBe("route:/docs/guides/intro");
        expect(match("/docs/guides/private")).toBeNull();
      });
    });

    it("leaves out the layouts that only an omitted route handler reaches", async () => {
      await withScannedApp((graph) => {
        const moduleCode = generateBrowserRouteManifestModule(graph.routeManifest);
        expect(moduleCode).not.toContain("internal-status");
        expect(moduleCode).not.toContain(":plan");
        expect(moduleCode).not.toContain(":rest");
        expect(moduleCode).not.toContain("private");
        const layouts = decodeBrowserRouteManifest(readBrowserRouteManifestModule(moduleCode))
          .segmentGraph.layouts;
        expect([...layouts.values()].map(toPattern)).toEqual(["/"]);
      });
    });

    it("leaves out the root boundary that only an omitted route handler reaches", async () => {
      await withScannedApp(
        (graph) => {
          const moduleCode = generateBrowserRouteManifestModule(graph.routeManifest);
          expect(moduleCode).not.toContain("(ops)");
          expect(moduleCode).not.toContain("ops-status");
          const { rootBoundaries } = decodeBrowserRouteManifest(
            readBrowserRouteManifestModule(moduleCode),
          ).segmentGraph;
          expect(rootBoundaries.size).toBe(1);
          expect([...rootBoundaries.values()][0].treePath).toContain("(site)");
        },
        {
          "(site)/layout.tsx": PAGE,
          "(site)/page.tsx": PAGE,
          "(ops)/layout.tsx": PAGE,
          "(ops)/ops-status/route.ts": HANDLER,
        },
      );
    });

    it("ships a route handler that blocks a page match without its layouts or root boundary", async () => {
      await withScannedApp(
        (graph) => {
          const moduleCode = generateBrowserRouteManifestModule(graph.routeManifest);
          expect(moduleCode).not.toContain("(ops)");
          const routeManifest = decodeBrowserRouteManifest(
            readBrowserRouteManifestModule(moduleCode),
          );
          expect(routeManifest.segmentGraph.routes.get("route:/docs/private")).toMatchObject({
            layoutIds: [],
            pageId: null,
            rootBoundaryId: null,
            slotIds: [],
          });
          expect(
            matchOptimisticRouteManifestRoute({
              basePath: "",
              href: "/docs/private",
              routeManifest,
            })?.route.id,
          ).toBe("route:/docs/private");
        },
        {
          "(site)/layout.tsx": PAGE,
          "(site)/docs/[...path]/page.tsx": PAGE,
          "(ops)/layout.tsx": PAGE,
          "(ops)/docs/private/route.ts": HANDLER,
        },
      );
    });

    it("ships a route handler that blocks a page match without its slot bindings", async () => {
      await withScannedApp(
        (graph) => {
          const handlerId = "route:/docs/private";
          expect(graph.routeManifest.segmentGraph.routes.get(handlerId)?.slotIds).not.toEqual([]);
          const routeManifest = decodeBrowserRouteManifest(
            readBrowserRouteManifestModule(generateBrowserRouteManifestModule(graph.routeManifest)),
          );
          expect(routeManifest.segmentGraph.routes.get(handlerId)?.slotIds).toEqual([]);
          expect(
            [...routeManifest.segmentGraph.slotBindings.values()].filter(
              (binding) => binding.routeId === handlerId,
            ),
          ).toEqual([]);
        },
        {
          "(site)/layout.tsx": PAGE,
          "(site)/docs/[...path]/page.tsx": PAGE,
          "(ops)/layout.tsx": PAGE,
          "(ops)/@panel/default.tsx": PAGE,
          "(ops)/docs/private/route.ts": HANDLER,
        },
      );
    });

    it("keeps a route handler wherever its URLs lead the trie to a page it outranks", async () => {
      const matchIn = (graph: Awaited<ReturnType<typeof buildAppRouteGraph>>) => {
        const routeManifest = decodeBrowserRouteManifest(
          readBrowserRouteManifestModule(generateBrowserRouteManifestModule(graph.routeManifest)),
        );
        return (href: string) =>
          matchOptimisticRouteManifestRoute({ basePath: "", href, routeManifest })?.route.id ??
          null;
      };
      // `/hooks/settings` names the page's static segment, and the handler's
      // static `hooks` outranks the page's dynamic `[lang]`.
      await withScannedApp(
        (graph) => {
          expect(matchIn(graph)("/hooks/settings")).toBe("route:/hooks/:event");
        },
        {
          "layout.tsx": PAGE,
          "page.tsx": PAGE,
          "[lang]/settings/page.tsx": PAGE,
          "hooks/[event]/route.ts": HANDLER,
        },
      );
      // The trie never leaves the static `files` subtree, but a two-segment
      // remainder fails inside it and falls back to the root catch-all.
      await withScannedApp(
        (graph) => {
          const match = matchIn(graph);
          expect(match("/en/files/a/b")).toBe("route:/:lang/files/:path+");
          expect(match("/en/files/a")).toBe("route:/:lang/files/:name");
        },
        {
          "layout.tsx": PAGE,
          "page.tsx": PAGE,
          "[lang]/files/[name]/page.tsx": PAGE,
          "[lang]/files/[...path]/route.ts": HANDLER,
          "[...all]/page.tsx": PAGE,
        },
      );
    });
  });

  it("constructs route module imports and route entries from the scanned app shape", () => {
    const routes = [
      {
        pattern: "/",
        patternParts: [],
        pagePath: "/tmp/test/app/page.tsx",
        routePath: null,
        layouts: ["/tmp/test/app/layout.tsx"],
        templates: [],
        parallelSlots: [],
        loadingPath: null,
        errorPath: null,
        layoutErrorPaths: [null],
        notFoundPath: "/tmp/test/app/not-found.tsx",
        notFoundPaths: ["/tmp/test/app/not-found.tsx"],
        forbiddenPath: "/tmp/test/app/forbidden.tsx",
        forbiddenPaths: ["/tmp/test/app/forbidden.tsx"],
        unauthorizedPath: "/tmp/test/app/unauthorized.tsx",
        unauthorizedPaths: ["/tmp/test/app/unauthorized.tsx"],
        routeSegments: [],
        templateTreePositions: [],
        layoutTreePositions: [0],
        isDynamic: false,
        params: [],
        siblingIntercepts: [],
      },
      {
        ids: {
          route: "route:/dashboard/:id",
          page: "page:/dashboard/:id",
          routeHandler: "route-handler:/dashboard/:id",
          rootBoundary: "root-boundary:/",
          layouts: ["layout:/", "layout:/dashboard"],
          templates: ["template:/dashboard"],
          slots: {
            "modal:/tmp/test/app/dashboard/@modal": "slot:modal:/dashboard",
          },
        },
        pattern: "/dashboard/:id",
        patternParts: ["dashboard", ":id"],
        pagePath: "/tmp/test/app/dashboard/[id]/page.tsx",
        routePath: "/tmp/test/app/dashboard/[id]/route.ts",
        layouts: ["/tmp/test/app/layout.tsx", "/tmp/test/app/dashboard/layout.tsx"],
        templates: ["/tmp/test/app/dashboard/template.tsx"],
        parallelSlots: [
          {
            id: "slot:modal:/dashboard",
            key: "modal:/tmp/test/app/dashboard/@modal",
            name: "modal",
            ownerDir: "/tmp/test/app/dashboard/@modal",
            ownerTreePath: "/dashboard",
            hasPage: true,
            pagePath: "/tmp/test/app/dashboard/@modal/page.tsx",
            defaultPath: "/tmp/test/app/dashboard/@modal/default.tsx",
            layoutPath: "/tmp/test/app/dashboard/@modal/layout.tsx",
            loadingPath: "/tmp/test/app/dashboard/@modal/loading.tsx",
            errorPath: "/tmp/test/app/dashboard/@modal/error.tsx",
            interceptingRoutes: [
              {
                convention: ".",
                targetPattern: "/photos/:photoId",
                sourceMatchPattern: "/dashboard",
                pagePath: "/tmp/test/app/dashboard/@modal/(.)photos/[photoId]/page.tsx",
                layoutPaths: ["/tmp/test/app/dashboard/@modal/(.)photos/layout.tsx"],
                params: ["photoId"],
              },
            ],
            layoutIndex: 1,
            routeSegments: ["@modal"],
          },
        ],
        loadingPath: "/tmp/test/app/dashboard/loading.tsx",
        errorPath: "/tmp/test/app/dashboard/error.tsx",
        layoutErrorPaths: [null, "/tmp/test/app/dashboard/error.tsx"],
        notFoundPath: "/tmp/test/app/dashboard/not-found.tsx",
        notFoundPaths: ["/tmp/test/app/not-found.tsx", "/tmp/test/app/dashboard/not-found.tsx"],
        forbiddenPath: null,
        forbiddenPaths: ["/tmp/test/app/forbidden.tsx", null],
        unauthorizedPath: null,
        unauthorizedPaths: ["/tmp/test/app/unauthorized.tsx", null],
        routeSegments: ["dashboard", "[id]"],
        templateTreePositions: [1],
        layoutTreePositions: [0, 1],
        isDynamic: true,
        params: ["id"],
        rootParamNames: ["id"],
        siblingIntercepts: [],
      },
    ] satisfies AppRoute[];

    const manifest = buildAppRscManifestCode({
      routes,
      metadataRoutes: [],
      globalErrorPath: "/tmp/test/app/global-error.tsx",
    });

    const imports = manifest.imports.join("\n");
    // The root layout stays eager (`import * as`, always needed for every
    // render) and is additionally referenced by a lazy loader for the route's
    // `layouts` array, so its path appears in both an eager and a lazy import.
    expect(imports.match(/\/tmp\/test\/app\/layout\.tsx/g)).toHaveLength(2);
    // Every per-route module — pages, route handlers, layouts, templates,
    // boundaries and intercepting pages/layouts — is emitted as a lazy `() =>
    // import()` loader. Only the always-needed root boundaries (root layout,
    // not-found/forbidden/unauthorized) and global-error stay eager `import * as`.
    expect(imports).toContain('const load_0 = () => import("/tmp/test/app/page.tsx");');
    expect(imports).toContain(
      'const load_5 = () => import("/tmp/test/app/dashboard/[id]/page.tsx");',
    );
    expect(imports).toContain(
      'const load_6 = () => import("/tmp/test/app/dashboard/[id]/route.ts");',
    );
    expect(imports).toContain(
      'const load_17 = () => import("/tmp/test/app/dashboard/@modal/(.)photos/[photoId]/page.tsx");',
    );
    expect(imports).toContain('import * as mod_4 from "/tmp/test/app/global-error.tsx";');

    expect(manifest.rootNotFoundVar).toBe("mod_0");
    expect(manifest.rootForbiddenVar).toBe("mod_1");
    expect(manifest.rootUnauthorizedVar).toBe("mod_2");
    expect(manifest.rootLayoutVars).toEqual(["mod_3"]);
    expect(manifest.globalErrorVar).toBe("mod_4");

    const dynamicRouteEntry = manifest.routeEntries[1];
    expect(dynamicRouteEntry).toContain('"route":"route:/dashboard/:id"');
    expect(dynamicRouteEntry).toContain(
      '"modal:/tmp/test/app/dashboard/@modal":"slot:modal:/dashboard"',
    );
    expect(dynamicRouteEntry).toContain('id: "slot:modal:/dashboard"');
    expect(dynamicRouteEntry).toContain('pattern: "/dashboard/:id"');
    expect(dynamicRouteEntry).toContain("page: null");
    expect(dynamicRouteEntry).toContain("__loadPage: load_5");
    expect(dynamicRouteEntry).toContain("routeHandler: null");
    expect(dynamicRouteEntry).toContain("__loadRouteHandler: load_6");
    // Layouts are `null` placeholders hydrated on demand from `__loadLayouts`.
    expect(dynamicRouteEntry).toContain("layouts: [null, null]");
    expect(dynamicRouteEntry).toContain("__loadLayouts: [load_1, load_7]");
    expect(dynamicRouteEntry).toContain('"modal:/tmp/test/app/dashboard/@modal": {');
    expect(dynamicRouteEntry).toContain("interceptLayouts: [null]");
    expect(dynamicRouteEntry).toContain("__loadInterceptLayouts: [load_18]");
    expect(dynamicRouteEntry).toContain("page: null");
    expect(dynamicRouteEntry).toContain("__pageLoader: load_17");
    expect(dynamicRouteEntry).toContain('params: ["photoId"]');
    expect(manifest.generateStaticParamsEntries).toEqual([
      '  "/dashboard/:id": __createAppPrerenderStaticParamsResolver([{ load: load_5 }], ["id"]),',
    ]);
  });

  it("emits lazy per-segment loading modules with their tree positions", () => {
    const route = {
      ...minimalAppRoutes[0],
      pattern: "/parent/slow",
      patternParts: ["parent", "slow"],
      pagePath: "/tmp/test/app/parent/slow/page.tsx",
      loadingPath: "/tmp/test/app/parent/slow/loading.tsx",
      loadingPaths: ["/tmp/test/app/parent/loading.tsx", "/tmp/test/app/parent/slow/loading.tsx"],
      loadingTreePositions: [1, 2],
      routeSegments: ["parent", "slow"],
    } satisfies AppRoute;

    const manifest = buildAppRscManifestCode({ routes: [route] });
    const routeEntry = manifest.routeEntries[0];

    expect(manifest.imports.join("\n")).toContain("/tmp/test/app/parent/loading.tsx");
    expect(manifest.imports.join("\n")).toContain("/tmp/test/app/parent/slow/loading.tsx");
    expect(routeEntry).toContain("loadings: [null, null]");
    expect(routeEntry).toContain("__loadLoadings: [load_");
    expect(routeEntry).toContain("loadingTreePositions: [1,2]");
  });

  it("wires Route Handler generateStaticParams into staged path discovery", () => {
    const route = {
      ...minimalAppRoutes[1],
      pattern: "/api/items/:slug",
      patternParts: ["api", "items", ":slug"],
      pagePath: null,
      routePath: "/tmp/test/app/api/items/[slug]/route.ts",
      routeSegments: ["api", "items", "[slug]"],
      isDynamic: true,
      params: ["slug"],
    } satisfies AppRoute;

    const manifest = buildAppRscManifestCode({ routes: [route] });

    expect(manifest.imports).toContain(
      'const load_0 = () => import("/tmp/test/app/api/items/[slug]/route.ts");',
    );
    expect(manifest.generateStaticParamsEntries).toEqual([
      '  "/api/items/:slug": __createAppPrerenderStaticParamsResolver([{ load: load_0 }], []),',
    ]);
  });

  it("emits positional loading modules for named slots and intercepted branches", () => {
    const route = {
      ...minimalAppRoutes[0],
      parallelSlots: [
        {
          id: "slot:modal:/",
          key: "modal@modal",
          name: "modal",
          ownerDir: "/tmp/test/app/@modal",
          ownerTreePath: "/",
          ownerTreePosition: 0,
          hasPage: true,
          pagePath: "/tmp/test/app/@modal/nested/page.tsx",
          defaultPath: null,
          layoutPath: null,
          configLayoutPaths: [],
          configLayoutTreePositions: [],
          loadingPath: "/tmp/test/app/@modal/loading.tsx",
          loadingPaths: [
            "/tmp/test/app/@modal/loading.tsx",
            "/tmp/test/app/@modal/nested/loading.tsx",
          ],
          loadingTreePositions: [0, 1],
          errorPath: null,
          interceptingRoutes: [
            {
              convention: ".",
              targetPattern: "/photo/:id",
              sourceMatchPattern: "/",
              pagePath: "/tmp/test/app/@modal/(.)photo/[id]/page.tsx",
              layoutPaths: [],
              loadingPaths: ["/tmp/test/app/@modal/(.)photo/loading.tsx"],
              loadingTreePositions: [1],
              params: ["id"],
            },
          ],
          layoutIndex: 0,
          routeSegments: ["nested"],
        },
      ],
    } satisfies AppRoute;

    const manifest = buildAppRscManifestCode({ routes: [route] });
    const imports = manifest.imports.join("\n");
    const routeEntry = manifest.routeEntries[0];

    expect(imports).toContain("/tmp/test/app/@modal/nested/loading.tsx");
    expect(imports).toContain("/tmp/test/app/@modal/(.)photo/loading.tsx");
    expect(routeEntry).toContain("ownerTreePosition: 0");
    expect(routeEntry).toContain("loadings: [null, null]");
    expect(routeEntry).toContain("loadingTreePositions: [0,1]");
    expect(routeEntry).toContain("interceptLoadings: [null]");
    expect(routeEntry).toContain("interceptLoadingTreePositions: [1]");
  });

  it("emits positional not-found modules for named slots and intercepted branches", () => {
    const route = {
      ...minimalAppRoutes[0],
      parallelSlots: [
        {
          id: "slot:modal:/",
          key: "modal@modal",
          name: "modal",
          ownerDir: "/tmp/test/app/@modal",
          ownerTreePath: "/",
          ownerTreePosition: 0,
          hasPage: true,
          pagePath: "/tmp/test/app/@modal/nested/page.tsx",
          defaultPath: null,
          layoutPath: null,
          configLayoutPaths: [],
          configLayoutTreePositions: [],
          loadingPath: null,
          errorPath: null,
          notFoundPath: "/tmp/test/app/@modal/nested/not-found.tsx",
          notFoundTreePosition: 1,
          notFoundPaths: [
            "/tmp/test/app/@modal/not-found.tsx",
            "/tmp/test/app/@modal/nested/not-found.tsx",
          ],
          notFoundTreePositions: [0, 1],
          interceptingRoutes: [
            {
              convention: ".",
              targetPattern: "/photo/:id",
              sourceMatchPattern: "/",
              pagePath: "/tmp/test/app/@modal/(.)photo/[id]/page.tsx",
              layoutPaths: [],
              notFoundPaths: ["/tmp/test/app/@modal/(.)photo/not-found.tsx"],
              notFoundTreePositions: [1],
              params: ["id"],
            },
          ],
          layoutIndex: 0,
          routeSegments: ["nested"],
        },
      ],
      siblingIntercepts: [
        {
          convention: ".",
          targetPattern: "/item/:id",
          sourceMatchPattern: "/",
          pagePath: "/tmp/test/app/(.)item/[id]/page.tsx",
          layoutPaths: [],
          notFoundPaths: ["/tmp/test/app/(.)item/[id]/not-found.tsx"],
          notFoundTreePositions: [2],
          params: ["id"],
        },
      ],
    } satisfies AppRoute;

    const manifest = buildAppRscManifestCode({ routes: [route] });
    const imports = manifest.imports.join("\n");
    const routeEntry = manifest.routeEntries[0];

    expect(imports).toContain("/tmp/test/app/@modal/not-found.tsx");
    expect(imports).toContain("/tmp/test/app/@modal/nested/not-found.tsx");
    expect(imports).toContain("/tmp/test/app/@modal/(.)photo/not-found.tsx");
    expect(imports).toContain("/tmp/test/app/(.)item/[id]/not-found.tsx");
    expect(routeEntry).toContain("__loadNotFounds: [load_");
    expect(routeEntry).toContain("notFoundTreePositions: [0,1]");
    expect(routeEntry).toContain("interceptNotFounds: [null]");
    expect(routeEntry).toContain("__loadInterceptNotFounds: [load_");
    expect(routeEntry).toContain("interceptNotFoundTreePositions: [1]");
    expect(routeEntry).toContain("interceptNotFoundTreePositions: [2]");
  });

  it("emits positional error modules for named slots", () => {
    const route = {
      ...minimalAppRoutes[0],
      parallelSlots: [
        {
          id: "slot:modal:/",
          key: "modal@modal",
          name: "modal",
          ownerDir: "/tmp/test/app/@modal",
          ownerTreePath: "/",
          ownerTreePosition: 0,
          hasPage: true,
          pagePath: "/tmp/test/app/@modal/nested/page.tsx",
          defaultPath: null,
          layoutPath: null,
          configLayoutPaths: [],
          configLayoutTreePositions: [],
          loadingPath: null,
          errorPath: "/tmp/test/app/@modal/error.tsx",
          errorPaths: ["/tmp/test/app/@modal/error.tsx", "/tmp/test/app/@modal/nested/error.tsx"],
          errorTreePositions: [0, 1],
          interceptingRoutes: [],
          layoutIndex: 0,
          routeSegments: ["nested"],
        },
      ],
    } satisfies AppRoute;

    const manifest = buildAppRscManifestCode({ routes: [route] });
    const imports = manifest.imports.join("\n");
    const routeEntry = manifest.routeEntries[0];

    expect(imports).toContain("/tmp/test/app/@modal/nested/error.tsx");
    expect(routeEntry).toContain("errors: [null, null]");
    expect(routeEntry).toContain("__loadErrors: [load_");
    expect(routeEntry).toContain("errorTreePositions: [0,1]");
  });

  it("keeps a grouped root page's layout and not-found out of the root boundaries", () => {
    const routes = [
      {
        pattern: "/",
        patternParts: [],
        pagePath: "/tmp/test/app/(marketing)/page.tsx",
        routePath: null,
        layouts: ["/tmp/test/app/layout.tsx", "/tmp/test/app/(marketing)/layout.tsx"],
        templates: [],
        parallelSlots: [],
        loadingPath: null,
        errorPath: null,
        layoutErrorPaths: [null, null],
        notFoundPath: "/tmp/test/app/(marketing)/not-found.tsx",
        notFoundPaths: ["/tmp/test/app/not-found.tsx", "/tmp/test/app/(marketing)/not-found.tsx"],
        forbiddenPath: null,
        forbiddenPaths: [null, null],
        unauthorizedPath: null,
        unauthorizedPaths: [null, null],
        routeSegments: ["(marketing)"],
        templateTreePositions: [],
        layoutTreePositions: [0, 1],
        isDynamic: false,
        params: [],
        siblingIntercepts: [],
      },
    ] satisfies AppRoute[];

    const manifest = buildAppRscManifestCode({ routes, metadataRoutes: [], globalErrorPath: null });
    const imports = manifest.imports.join("\n");

    expect(rootBoundaryRouteFiles(routes, "/tmp/test/app/not-found.tsx")).toEqual([
      "/tmp/test/app/layout.tsx",
      "/tmp/test/app/not-found.tsx",
    ]);
    // A route miss renders these at any URL, so their server actions are
    // owned everywhere, as in Next.js's /_not-found entry.
    expect(appLayoutRouteMissFiles(routes)).toEqual([
      "/tmp/test/app/layout.tsx",
      "/tmp/test/app/not-found.tsx",
    ]);
    expect(manifest.rootLayoutVars).toHaveLength(1);
    expect(imports).toContain(
      `import * as ${manifest.rootLayoutVars[0]} from "/tmp/test/app/layout.tsx";`,
    );
    expect(imports).toContain(
      `import * as ${manifest.rootNotFoundVar} from "/tmp/test/app/not-found.tsx";`,
    );
  });

  it("renders app/not-found in an app without app/layout", () => {
    const routes = [
      {
        pattern: "/:locale",
        patternParts: [":locale"],
        pagePath: "/tmp/test/app/[locale]/page.tsx",
        routePath: null,
        layouts: ["/tmp/test/app/[locale]/layout.tsx"],
        templates: [],
        parallelSlots: [],
        loadingPath: null,
        errorPath: null,
        layoutErrorPaths: [null],
        notFoundPath: "/tmp/test/app/[locale]/not-found.tsx",
        notFoundPaths: ["/tmp/test/app/[locale]/not-found.tsx"],
        segmentNotFoundPaths: [
          "/tmp/test/app/not-found.tsx",
          "/tmp/test/app/[locale]/not-found.tsx",
        ],
        segmentNotFoundTreePositions: [0, 1],
        forbiddenPath: null,
        forbiddenPaths: [null],
        unauthorizedPath: null,
        unauthorizedPaths: [null],
        routeSegments: ["[locale]"],
        templateTreePositions: [],
        layoutTreePositions: [1],
        isDynamic: true,
        params: ["locale"],
        siblingIntercepts: [],
      },
    ] satisfies AppRoute[];

    const manifest = buildAppRscManifestCode({
      routes,
      metadataRoutes: [],
      globalErrorPath: null,
      appNotFoundPath: "/tmp/test/app/not-found.tsx",
    });

    expect(manifest.hasAppRootLayout).toBe(false);
    expect(manifest.imports.join("\n")).toContain(
      `import * as ${manifest.appNotFoundVar} from "/tmp/test/app/not-found.tsx";`,
    );
    // A render without a matched route ships only the not-found's client
    // references, not those of a route group's root layout it never renders.
    expect(rootBoundaryRouteFiles(routes, "/tmp/test/app/not-found.tsx")).toEqual([
      "/tmp/test/app/not-found.tsx",
    ]);
    // Nor does any render load a route group's boundaries outside its routes.
    expect(rootBoundaryFiles(routes)).toEqual([]);
    // Without app/layout, app/not-found alone owns route-miss actions.
    expect(appLayoutRouteMissFiles(routes)).toEqual([]);
  });

  it("renders app/not-found in an app with only route handlers, also below a nearer not-found", () => {
    const routes = [
      {
        pattern: "/api",
        patternParts: ["api"],
        pagePath: null,
        routePath: "/tmp/test/app/api/route.ts",
        layouts: [],
        templates: [],
        parallelSlots: [],
        loadingPath: null,
        errorPath: null,
        layoutErrorPaths: [],
        notFoundPath: "/tmp/test/app/api/not-found.tsx",
        notFoundTreePosition: 1,
        notFoundPaths: [],
        segmentNotFoundPaths: [],
        segmentNotFoundTreePositions: [],
        forbiddenPath: null,
        forbiddenPaths: [],
        unauthorizedPath: null,
        unauthorizedPaths: [],
        routeSegments: ["api"],
        templateTreePositions: [],
        layoutTreePositions: [],
        isDynamic: false,
        params: [],
        siblingIntercepts: [],
      },
    ] satisfies AppRoute[];

    const manifest = buildAppRscManifestCode({
      routes,
      metadataRoutes: [],
      globalErrorPath: null,
      appNotFoundPath: "/tmp/test/app/not-found.tsx",
    });

    expect(manifest.hasAppRootLayout).toBe(false);
    expect(manifest.imports.join("\n")).toContain(
      `import * as ${manifest.appNotFoundVar} from "/tmp/test/app/not-found.tsx";`,
    );
  });

  // #3787: app/layout with no App page. No route reveals the layout, but
  // Next.js's /_not-found page still holds it, so a route miss renders
  // app/not-found inside app/layout, not in the default layout.
  // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/build/webpack/loaders/next-app-loader/index.ts
  it("renders app/not-found in app/layout when no route reveals the layout", () => {
    const routes = [
      {
        pattern: "/api",
        patternParts: ["api"],
        pagePath: null,
        routePath: "/tmp/test/app/api/route.ts",
        layouts: [],
        templates: [],
        parallelSlots: [],
        loadingPath: null,
        errorPath: null,
        layoutErrorPaths: [],
        notFoundPath: null,
        notFoundPaths: [],
        segmentNotFoundPaths: [],
        segmentNotFoundTreePositions: [],
        forbiddenPath: null,
        forbiddenPaths: [],
        unauthorizedPath: null,
        unauthorizedPaths: [],
        routeSegments: ["api"],
        templateTreePositions: [],
        layoutTreePositions: [],
        isDynamic: false,
        params: [],
        siblingIntercepts: [],
      },
    ] satisfies AppRoute[];
    const appLayoutPath = "/tmp/test/app/layout.tsx";
    const appNotFoundPath = "/tmp/test/app/not-found.tsx";

    for (const testRoutes of [[], routes]) {
      const manifest = buildAppRscManifestCode({
        routes: testRoutes,
        metadataRoutes: [],
        globalErrorPath: null,
        appNotFoundPath,
        appLayoutPath,
      });

      expect(manifest.hasAppRootLayout).toBe(true);
      expect(manifest.appNotFoundVar).toBeNull();
      expect(manifest.rootLayoutVars).toHaveLength(1);
      const imports = manifest.imports.join("\n");
      expect(imports).toContain(
        `import * as ${manifest.rootLayoutVars[0]} from "/tmp/test/app/layout.tsx";`,
      );
      expect(imports).toContain(
        `import * as ${manifest.rootNotFoundVar} from "/tmp/test/app/not-found.tsx";`,
      );
      // A route miss renders both, so both own its client references and actions.
      expect(rootBoundaryRouteFiles(testRoutes, appNotFoundPath, appLayoutPath)).toEqual([
        appLayoutPath,
        appNotFoundPath,
      ]);
      expect(appLayoutRouteMissFiles(testRoutes, { appLayoutPath, appNotFoundPath })).toEqual([
        appLayoutPath,
        appNotFoundPath,
      ]);
    }
  });

  it("derives route-miss root boundaries when the app has no root page", () => {
    const routes = [
      {
        pattern: "/server",
        patternParts: ["server"],
        pagePath: "/tmp/test/app/server/page.tsx",
        routePath: null,
        layouts: ["/tmp/test/app/layout.tsx"],
        templates: [],
        parallelSlots: [],
        loadingPath: null,
        errorPath: null,
        layoutErrorPaths: [null],
        notFoundPath: "/tmp/test/app/not-found.tsx",
        notFoundPaths: ["/tmp/test/app/not-found.tsx"],
        forbiddenPath: null,
        forbiddenPaths: ["/tmp/test/app/forbidden.tsx"],
        unauthorizedPath: null,
        unauthorizedPaths: ["/tmp/test/app/unauthorized.tsx"],
        routeSegments: ["server"],
        templateTreePositions: [],
        layoutTreePositions: [0],
        isDynamic: false,
        params: [],
        siblingIntercepts: [],
      },
    ] satisfies AppRoute[];

    const manifest = buildAppRscManifestCode({
      routes,
      metadataRoutes: [],
      globalErrorPath: null,
    });

    // Every per-route module is lazy-loaded, so the eager `import * as mod_N`
    // numbering starts at the always-eager root boundaries: not-found,
    // forbidden, unauthorized, then the root layout.
    expect(manifest.rootNotFoundVar).toBe("mod_0");
    expect(manifest.rootForbiddenVar).toBe("mod_1");
    expect(manifest.rootUnauthorizedVar).toBe("mod_2");
    expect(manifest.rootLayoutVars).toEqual(["mod_3"]);
  });

  it("exposes layout-level generateStaticParams to App Router prerender", () => {
    // Ported from Next.js: test/e2e/app-dir/app-root-params-getters/generate-static-params.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-root-params-getters/generate-static-params.test.ts
    const routes = [
      {
        pattern: "/:lang/:locale/other/:slug",
        patternParts: [":lang", ":locale", "other", ":slug"],
        pagePath: "/tmp/test/app/[lang]/[locale]/other/[slug]/page.tsx",
        routePath: null,
        layouts: ["/tmp/test/app/[lang]/[locale]/layout.tsx"],
        templates: [],
        parallelSlots: [],
        loadingPath: null,
        errorPath: null,
        layoutErrorPaths: [null],
        notFoundPath: null,
        notFoundPaths: [null],
        forbiddenPath: null,
        forbiddenPaths: [null],
        unauthorizedPath: null,
        unauthorizedPaths: [null],
        routeSegments: ["[lang]", "[locale]", "other", "[slug]"],
        templateTreePositions: [],
        layoutTreePositions: [2],
        isDynamic: true,
        params: ["lang", "locale", "slug"],
        rootParamNames: ["lang", "locale"],
        siblingIntercepts: [],
      },
    ] satisfies AppRoute[];

    const manifest = buildAppRscManifestCode({
      routes,
      metadataRoutes: [],
      globalErrorPath: null,
    });

    expect(manifest.generateStaticParamsEntries).toEqual([
      '  "/:lang/:locale/other/:slug": __createAppPrerenderStaticParamsResolver([{ load: load_0 }], ["lang","locale"]),',
      '  "layouts:[lang]/[locale]": __createAppPrerenderStaticParamsResolver([{ load: load_1 }], ["lang","locale"]),',
    ]);
    expect(manifest.rootParamNameEntries).toEqual([
      '  "/:lang/:locale/other/:slug": ["lang","locale"],',
      '  "/:lang/:locale": ["lang","locale"],',
    ]);
  });

  it("keys a prefix's layout generateStaticParams apart from the page there", () => {
    // Next.js composes a route's params from its own loader tree only
    // (build/static-paths/app.ts), so /[slug]/details reads the [slug] layout
    // without the sibling app/[slug]/page.tsx.
    const route = {
      pattern: "/:slug",
      patternParts: [":slug"],
      pagePath: "/tmp/test/app/[slug]/page.tsx",
      routePath: null,
      layouts: ["/tmp/test/app/[slug]/layout.tsx"],
      templates: [],
      parallelSlots: [],
      loadingPath: null,
      errorPath: null,
      layoutErrorPaths: [null],
      notFoundPath: null,
      notFoundPaths: [null],
      forbiddenPath: null,
      forbiddenPaths: [null],
      unauthorizedPath: null,
      unauthorizedPaths: [null],
      routeSegments: ["[slug]"],
      templateTreePositions: [],
      layoutTreePositions: [1],
      isDynamic: true,
      params: ["slug"],
      siblingIntercepts: [],
    } satisfies AppRoute;
    const routes = [
      route,
      {
        ...route,
        pattern: "/:slug/details",
        patternParts: [":slug", "details"],
        pagePath: "/tmp/test/app/[slug]/details/page.tsx",
        routeSegments: ["[slug]", "details"],
      },
    ] satisfies AppRoute[];

    const manifest = buildAppRscManifestCode({
      routes,
      metadataRoutes: [],
      globalErrorPath: null,
    });

    expect(manifest.generateStaticParamsEntries).toEqual([
      '  "/:slug": __createAppPrerenderStaticParamsResolver([{ load: load_1 }, { load: load_0 }], []),',
      '  "/:slug/details": __createAppPrerenderStaticParamsResolver([{ load: load_2 }], []),',
      '  "layouts:[slug]": __createAppPrerenderStaticParamsResolver([{ load: load_1 }], []),',
    ]);
  });

  it("keys layout generateStaticParams by each route's own tree", () => {
    // app/[slug]/(a)/layout.tsx and app/[slug]/(b)/layout.tsx share the /:slug
    // URL prefix but sit in different loader trees; Next.js never composes a
    // route's params from a layout outside its own tree.
    const base = {
      routePath: null,
      templates: [],
      parallelSlots: [],
      loadingPath: null,
      errorPath: null,
      layoutErrorPaths: [null],
      notFoundPath: null,
      notFoundPaths: [null],
      forbiddenPath: null,
      forbiddenPaths: [null],
      unauthorizedPath: null,
      unauthorizedPaths: [null],
      templateTreePositions: [],
      isDynamic: true,
      params: ["slug"],
      siblingIntercepts: [],
    };
    const routes = [
      {
        ...base,
        pattern: "/:slug/foo",
        patternParts: [":slug", "foo"],
        pagePath: "/tmp/test/app/[slug]/(a)/foo/page.tsx",
        layouts: ["/tmp/test/app/[slug]/(a)/layout.tsx"],
        layoutTreePositions: [2],
        routeSegments: ["[slug]", "(a)", "foo"],
      },
      {
        ...base,
        pattern: "/:slug/bar",
        patternParts: [":slug", "bar"],
        pagePath: "/tmp/test/app/[slug]/(b)/bar/page.tsx",
        layouts: ["/tmp/test/app/[slug]/(b)/layout.tsx"],
        layoutTreePositions: [2],
        routeSegments: ["[slug]", "(b)", "bar"],
      },
      {
        ...base,
        pattern: "/:slug",
        patternParts: [":slug"],
        pagePath: "/tmp/test/app/[slug]/(c)/page.tsx",
        layouts: [],
        layoutTreePositions: [],
        routeSegments: ["[slug]", "(c)"],
      },
    ] satisfies AppRoute[];

    const manifest = buildAppRscManifestCode({
      routes,
      metadataRoutes: [],
      globalErrorPath: null,
    });

    expect(manifest.generateStaticParamsEntries).toEqual([
      '  "/:slug/foo": __createAppPrerenderStaticParamsResolver([{ load: load_0 }], []),',
      '  "/:slug/bar": __createAppPrerenderStaticParamsResolver([{ load: load_2 }], []),',
      '  "/:slug": __createAppPrerenderStaticParamsResolver([{ load: load_4 }], []),',
      '  "layouts:[slug]/(a)": __createAppPrerenderStaticParamsResolver([{ load: load_1 }], []),',
      '  "layouts:[slug]/(b)": __createAppPrerenderStaticParamsResolver([{ load: load_3 }], []),',
    ]);
  });

  it("keeps same-prefix layouts in one tree as separate generateStaticParams providers", () => {
    // app/[lang]/layout.tsx and app/[lang]/(group)/layout.tsx both sit at the
    // /:lang prefix, but Next.js calls each loader-tree segment's
    // generateStaticParams as its own step (build/static-paths/app.ts
    // generateRouteStaticParams), so an empty result from the first must not
    // skip the second.
    const routes = [
      {
        pattern: "/:lang/:slug",
        patternParts: [":lang", ":slug"],
        pagePath: "/tmp/test/app/[lang]/(group)/[slug]/page.tsx",
        routePath: null,
        layouts: ["/tmp/test/app/[lang]/layout.tsx", "/tmp/test/app/[lang]/(group)/layout.tsx"],
        templates: [],
        parallelSlots: [],
        loadingPath: null,
        errorPath: null,
        layoutErrorPaths: [null, null],
        notFoundPath: null,
        notFoundPaths: [null, null],
        forbiddenPath: null,
        forbiddenPaths: [null, null],
        unauthorizedPath: null,
        unauthorizedPaths: [null, null],
        routeSegments: ["[lang]", "(group)", "[slug]"],
        templateTreePositions: [],
        layoutTreePositions: [1, 2],
        isDynamic: true,
        params: ["lang", "slug"],
        siblingIntercepts: [],
      },
    ] satisfies AppRoute[];

    const manifest = buildAppRscManifestCode({
      routes,
      metadataRoutes: [],
      globalErrorPath: null,
    });

    expect(manifest.generateStaticParamsEntries).toEqual([
      '  "/:lang/:slug": __createAppPrerenderStaticParamsResolver([{ load: load_0 }], []),',
      '  "layouts:[lang]": __createAppPrerenderStaticParamsResolver([{ load: load_1 }], []),',
      '  "layouts:[lang]/(group)": __createAppPrerenderStaticParamsResolver([{ load: load_2 }], []),',
    ]);
  });

  it("keys layout generateStaticParams with canonical decoded route patterns", () => {
    const routes = [
      {
        pattern: "/:lang/docs v2/:section/:slug",
        patternParts: [":lang", "docs v2", ":section", ":slug"],
        pagePath: "/tmp/test/app/[lang]/docs%20v2/[section]/[slug]/page.tsx",
        routePath: null,
        layouts: ["/tmp/test/app/[lang]/docs%20v2/[section]/layout.tsx"],
        templates: [],
        parallelSlots: [],
        loadingPath: null,
        errorPath: null,
        layoutErrorPaths: [null],
        notFoundPath: null,
        notFoundPaths: [null],
        forbiddenPath: null,
        forbiddenPaths: [null],
        unauthorizedPath: null,
        unauthorizedPaths: [null],
        routeSegments: ["[lang]", "docs%20v2", "[section]", "[slug]"],
        templateTreePositions: [],
        layoutTreePositions: [3],
        isDynamic: true,
        params: ["lang", "section", "slug"],
        rootParamNames: ["lang", "section"],
        siblingIntercepts: [],
      },
    ] satisfies AppRoute[];

    const manifest = buildAppRscManifestCode({
      routes,
      metadataRoutes: [],
      globalErrorPath: null,
    });

    expect(manifest.generateStaticParamsEntries).toEqual([
      '  "/:lang/docs v2/:section/:slug": __createAppPrerenderStaticParamsResolver([{ load: load_0 }], ["lang","section"]),',
      '  "layouts:[lang]/docs%20v2/[section]": __createAppPrerenderStaticParamsResolver([{ load: load_1 }], ["lang","section"]),',
    ]);
    expect(manifest.rootParamNameEntries).toEqual([
      '  "/:lang/docs v2/:section/:slug": ["lang","section"],',
      '  "/:lang/docs v2/:section": ["lang","section"],',
    ]);
  });

  it("emits a dynamic-import specifier for the global-not-found module when provided", () => {
    // Mirrors how vinext scans `app/global-not-found.tsx` in
    // packages/vinext/src/index.ts and threads it into the manifest so the
    // generated RSC entry can hand it to createAppFallbackRenderer.
    //
    // The module is intentionally NOT registered as a static `import * as` —
    // statically importing it co-locates global-not-found's CSS with the root
    // layout's CSS in a single chunk, and the CSS minifier (lightningcss) then
    // drops overlapping declarations as dead code, breaking the cascade for
    // route-miss 404s. Emitting a JSON-encoded specifier lets the entry
    // generator wrap the path in a dynamic `import()` for chunk isolation.
    // See https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/global-not-found
    // See Next.js test: test/e2e/app-dir/initial-css-order/initial-css-order.test.ts
    const manifest = buildAppRscManifestCode({
      routes: minimalAppRoutes,
      metadataRoutes: [],
      globalErrorPath: null,
      globalNotFoundPath: "/tmp/test/app/global-not-found.tsx",
    });

    // Must NOT appear in the static imports — that would defeat the chunk
    // isolation. The entry generator embeds it via `() => import(<specifier>)`.
    expect(manifest.imports.join("\n")).not.toContain("global-not-found");
    expect(manifest.globalNotFoundImportSpecifier).toBe('"/tmp/test/app/global-not-found.tsx"');
  });

  it("does not emit a global-not-found specifier when the path is absent", () => {
    const manifest = buildAppRscManifestCode({
      routes: minimalAppRoutes,
      metadataRoutes: [],
      globalErrorPath: null,
      globalNotFoundPath: null,
    });

    expect(manifest.imports.join("\n")).not.toContain("global-not-found");
    expect(manifest.globalNotFoundImportSpecifier).toBeNull();
  });

  it("serializes graph-minted ids without leaking the filesystem root", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-app-rsc-manifest-"));
    const appDir = path.join(tmpDir, "app");
    try {
      fs.mkdirSync(path.join(appDir, "(marketing)", "blog", "[slug]", "@modal"), {
        recursive: true,
      });
      fs.writeFileSync(path.join(appDir, "layout.tsx"), "export default function Layout() {}\n");
      fs.writeFileSync(
        path.join(appDir, "(marketing)", "layout.tsx"),
        "export default function Layout() {}\n",
      );
      fs.writeFileSync(
        path.join(appDir, "(marketing)", "blog", "[slug]", "layout.tsx"),
        "export default function Layout() {}\n",
      );
      fs.writeFileSync(
        path.join(appDir, "(marketing)", "blog", "[slug]", "template.tsx"),
        "export default function Template() {}\n",
      );
      fs.writeFileSync(
        path.join(appDir, "(marketing)", "blog", "[slug]", "page.tsx"),
        "export default function Page() {}\n",
      );
      fs.writeFileSync(
        path.join(appDir, "(marketing)", "blog", "[slug]", "@modal", "default.tsx"),
        "export default function Default() {}\n",
      );

      const graph = await buildAppRouteGraph(appDir, createValidFileMatcher());
      const manifest = buildAppRscManifestCode({
        routes: graph.routes,
        metadataRoutes: [],
        globalErrorPath: null,
      });

      const routeEntry = manifest.routeEntries.find((entry) =>
        entry.includes('pattern: "/blog/:slug"'),
      );

      expect(routeEntry).toBeDefined();
      expect(routeEntry).not.toContain(appDir);
      expect(routeEntry).toContain('"route":"route:/blog/:slug"');
      expect(routeEntry).toContain('"page":"page:/blog/:slug"');
      expect(routeEntry).toContain('"layout:/!KG1hcmtldGluZyk/blog/$d$slug"');
      expect(routeEntry).toContain('"template:/!KG1hcmtldGluZyk/blog/$d$slug"');
      expect(routeEntry).toContain(
        '"modal@(marketing)/blog/[slug]/@modal":"slot:modal:/!KG1hcmtldGluZyk/blog/$d$slug"',
      );
      expect(routeEntry).toContain('id: "slot:modal:/!KG1hcmtldGluZyk/blog/$d$slug"');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("embeds static metadata files and imports dynamic metadata modules", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-app-rsc-manifest-"));
    try {
      const staticManifestPath = path.join(tmpDir, "manifest.webmanifest");
      const dynamicOgPath = path.join(tmpDir, "blog", "[slug]", "opengraph-image.tsx");
      fs.mkdirSync(path.dirname(dynamicOgPath), { recursive: true });
      fs.writeFileSync(staticManifestPath, '{"name":"Vinext"}');
      fs.writeFileSync(dynamicOgPath, "export default function Image() {}");

      const manifest = buildAppRscManifestCode({
        routes: minimalAppRoutes,
        metadataRoutes: [
          {
            type: "manifest",
            isDynamic: false,
            filePath: staticManifestPath,
            routePrefix: "",
            routeSegments: [],
            servedUrl: "/manifest.webmanifest",
            contentType: "application/manifest+json",
          },
          {
            type: "opengraph-image",
            isDynamic: true,
            filePath: dynamicOgPath,
            routePrefix: "/blog/[slug]",
            routeSegments: ["blog", "[slug]"],
            servedUrl: "/blog/[slug]/opengraph-image",
            contentType: "image/png",
          },
        ],
        globalErrorPath: null,
      });

      const entries = manifest.metaRouteEntries.join("\n");
      expect(entries).toContain(
        `fileDataBase64: ${JSON.stringify(Buffer.from('{"name":"Vinext"}').toString("base64"))}`,
      );
      // Dynamic metadata modules get imported and referenced with a generated name
      expect(entries).toMatch(/module: mod_\d+/);
      expect(manifest.imports.some((imp) => imp.includes("opengraph-image.tsx"))).toBe(true);
      expect(entries).toContain('patternParts: ["blog",":slug","opengraph-image"]');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("throws a build-time error when a discovered static metadata file cannot be read", () => {
    expect(() =>
      buildAppRscManifestCode({
        routes: minimalAppRoutes,
        metadataRoutes: [
          {
            type: "manifest",
            isDynamic: false,
            filePath: "/tmp/test/app/missing-manifest.webmanifest",
            routePrefix: "",
            routeSegments: [],
            servedUrl: "/manifest.webmanifest",
            contentType: "application/manifest+json",
          },
        ],
        globalErrorPath: null,
      }),
    ).toThrow("[vinext] Failed to read metadata route file");
  });
});

// ── App Router entry template error paths ────────────────────────────

describe("App Router entry templates", () => {
  it("generates a parseable module-free App request stage", () => {
    const code = generateAppRequestRscEntry(
      "/tmp/test/app",
      minimalAppRoutes,
      null,
      [],
      "/tmp/test/app/global-error.tsx",
      "",
      false,
      { hasPagesDir: true },
    );

    expect(() => parseAst(code)).not.toThrow();
    expect(code).not.toContain("/tmp/test/app/page.tsx");
    expect(code).not.toContain("/tmp/test/app/layout.tsx");
    expect(code).not.toContain("/tmp/test/app/global-error.tsx");
    expect(code).toContain(
      'import * as __pagesRequestEntry from "virtual:vinext-pages-request-entry"',
    );
    expect(code).toContain(
      "matchPagesRoute(pathname, request) {\n    return __matchPagesFallbackRoute(__pagesRequestEntry, pathname, request);",
    );
    expect(code).not.toContain("virtual:vinext-rsc-entry");
    expect(code).toContain(
      'import { createAppRscRequestHandler } from "vinext/server/app-rsc-handler"',
    );
    expect(code).toContain('from "virtual:vinext-cdn-cache-adapter"');
    expect(code).not.toContain('from "virtual:vinext-cache-adapters"');
    // The request stage reads only the Workers Cache manifest's projection.
    expect(code).toContain(
      'import __cacheabilityRequestProjection from "virtual:vinext-cacheability-request-projection"',
    );
    expect(code).toContain("cacheabilityRequestProjection: __cacheabilityRequestProjection,");
    expect(code).not.toContain("virtual:vinext-cacheability-manifest");
    expect(code).toContain('dispatchPagesResponseStage(stageRequest, "api")');
    expect(code).toContain(
      "const route = __pagesRequestEntry.matchPageRoute?.(pagesUrl, stageRequest, excluded)?.route;",
    );
    expect(code).toContain(
      'dispatchPagesResponseStage(stageRequest, "page", route?.dataKind, __pagesRequestEntry.hasRequestAwareDocument, route?.runsInitialProps === true, renderOptions?.reportNoFallback ? { routes: renderOptions.noFallbackRoutes ?? [] } : undefined)',
    );
    expect(code).toContain("buildId: process.env.__VINEXT_BUILD_ID ?? null");
    expect(code).toContain("return __dispatchAppRequestStage(request, ctx, dispatchResponseStage");
    expect(code).toContain("handleRequest: __requestHandler");
    expect(code).not.toContain('kind: "app-full-request"');
    expect(code).not.toContain("crypto.randomUUID()");
    expect(code).not.toContain('request.headers.get("upgrade")');
    expect(code).not.toContain("__usesFullRequestGraph");
    expect(code).not.toContain("|| __isMetadataPath(pathname)");
    expect(code).toContain('"canUseCanonicalLoadingShell":false');
  });

  it("marks statically known force-dynamic App routes for shared-cache bypass", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-request-routes-"));
    const staticPage = path.join(tmpDir, "static-page.tsx");
    const dynamicPage = path.join(tmpDir, "dynamic-page.tsx");
    const dynamicLayout = path.join(tmpDir, "dynamic-layout.tsx");
    const dynamicHandler = path.join(tmpDir, "dynamic-route.ts");
    fs.writeFileSync(staticPage, "export default function Page() { return null; }");
    fs.writeFileSync(
      dynamicPage,
      'export const dynamic = "force-dynamic"; export default function Page() { return null; }',
    );
    fs.writeFileSync(
      dynamicLayout,
      'export const dynamic = "force-dynamic"; export default function Layout({ children }) { return children; }',
    );
    fs.writeFileSync(
      dynamicHandler,
      'export const dynamic = "force-dynamic"; export function GET() { return new Response(); }',
    );

    try {
      const code = generateAppRequestRscEntry(tmpDir, [
        { ...minimalAppRoutes[0], pattern: "/static", pagePath: staticPage, layouts: [] },
        { ...minimalAppRoutes[0], pattern: "/page", pagePath: dynamicPage, layouts: [] },
        {
          ...minimalAppRoutes[0],
          pattern: "/layout",
          pagePath: staticPage,
          layouts: [dynamicLayout],
        },
        {
          ...minimalAppRoutes[0],
          pattern: "/slot-intercept",
          pagePath: staticPage,
          layouts: [],
          parallelSlots: [
            {
              key: "modal@slot-intercept/@modal",
              name: "modal",
              ownerDir: tmpDir,
              ownerTreePath: "/slot-intercept",
              hasPage: false,
              pagePath: null,
              defaultPath: null,
              layoutPath: null,
              loadingPath: null,
              errorPath: null,
              interceptingRoutes: [
                {
                  convention: ".",
                  targetPattern: "/slot-intercept/photo",
                  sourceMatchPattern: "/slot-intercept",
                  pagePath: dynamicPage,
                  layoutPaths: [],
                  params: [],
                },
              ],
              layoutIndex: 0,
              routeSegments: null,
            },
          ],
        },
        {
          ...minimalAppRoutes[0],
          pattern: "/sibling-intercept",
          pagePath: staticPage,
          layouts: [],
          siblingIntercepts: [
            {
              convention: ".",
              targetPattern: "/sibling-intercept/photo",
              sourceMatchPattern: "/sibling-intercept",
              pagePath: staticPage,
              layoutPaths: [dynamicLayout],
              params: [],
            },
          ],
        },
        {
          ...minimalAppRoutes[0],
          pattern: "/api",
          pagePath: null,
          routePath: dynamicHandler,
          layouts: [],
        },
      ]);
      const serializedRoutes = code.match(/^const __routes = (.+);$/m)?.[1];
      expect(serializedRoutes).toBeDefined();
      type Intercept = { forceDynamic: boolean; targetPattern: string };
      const routes = JSON.parse(serializedRoutes!) as Array<{
        forceDynamic: boolean;
        pattern: string;
        siblingIntercepts?: Intercept[];
        slots?: Record<string, { intercepts: Intercept[] }>;
      }>;

      expect(
        Object.fromEntries(routes.map((route) => [route.pattern, route.forceDynamic])),
      ).toEqual({
        "/api": true,
        "/layout": true,
        "/page": true,
        // An interceptor's config applies only to the render it intercepts.
        "/sibling-intercept": false,
        "/slot-intercept": false,
        "/static": false,
      });
      const interceptForceDynamic = Object.fromEntries(
        routes.flatMap((route) =>
          [
            ...Object.values(route.slots ?? {}).flatMap((slot) => slot.intercepts),
            ...(route.siblingIntercepts ?? []),
          ].map((intercept) => [intercept.targetPattern, intercept.forceDynamic]),
        ),
      );
      expect(interceptForceDynamic).toEqual({
        "/sibling-intercept/photo": true,
        "/slot-intercept/photo": true,
      });
    } finally {
      fs.rmSync(tmpDir, { force: true, recursive: true });
    }
  });

  it("serializes a slot's pattern params for the request stage's useParams()", () => {
    const code = generateAppRequestRscEntry("/tmp/test/app", [
      {
        ...minimalAppRoutes[0],
        isDynamic: true,
        params: ["teamID"],
        pattern: "/:teamID/sub/folder",
        parallelSlots: [
          {
            key: "slot@app/[teamID]/@slot",
            name: "slot",
            ownerDir: "/tmp/test/app/[teamID]",
            ownerTreePath: "/[teamID]",
            hasPage: true,
            pagePath: "/tmp/test/app/[teamID]/@slot/[...catchAll]/page.tsx",
            defaultPath: null,
            layoutPath: null,
            loadingPath: null,
            errorPath: null,
            interceptingRoutes: [],
            layoutIndex: 0,
            routeSegments: ["[...catchAll]"],
            slotParamNames: ["teamID", "catchAll"],
            slotPatternParts: [":teamID", ":catchAll+"],
          },
        ],
      },
    ]);
    const serializedRoutes = code.match(/^const __routes = (.+);$/m)?.[1];
    const [route] = JSON.parse(serializedRoutes!) as Array<{ slots: Record<string, unknown> }>;

    expect(route.slots["slot@app/[teamID]/@slot"]).toMatchObject({
      __loadDefault: null,
      __loadPage: true,
      slotParamNames: ["teamID", "catchAll"],
      slotPatternParts: [":teamID", ":catchAll+"],
    });
    expect(code).not.toContain("/tmp/test/app/[teamID]/@slot/[...catchAll]/page.tsx");
  });

  it("reads MDX exports for plain and compound MDX page extensions", () => {
    // The decoded-pathname list reads MDX segment config only when the build
    // loads the MDX reader, which `page.mdx` files need as much as `.mdx` ones.
    expect(pageExtensionsIncludeMdx(["tsx", "mdx"])).toBe(true);
    expect(pageExtensionsIncludeMdx(["page.tsx", "page.mdx"])).toBe(true);
    expect(pageExtensionsIncludeMdx(["tsx", "ts", "md"])).toBe(false);
  });

  it("lists the static App pages that answer their decoded pathname in both RSC entries", async () => {
    // Next.js answers `/%61` beside `/[slug]` with the response cached under
    // `/a`, which exists only for a prerendered page. Segment config that
    // renders any segment of the direct tree dynamically, or on the edge
    // runtime, leaves no such entry.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-decoded-routes-"));
    const write = (name: string, source: string) => {
      const filePath = path.join(tmpDir, name);
      fs.writeFileSync(filePath, source);
      return filePath;
    };
    const staticPage = write("static-page.tsx", "export default function Page() { return null; }");
    const isrPage = write(
      "isr-page.tsx",
      "export const revalidate = 60; export default function Page() { return null; }",
    );
    const forceDynamicPage = write(
      "force-dynamic-page.tsx",
      'export const dynamic = "force-dynamic"; export default function Page() { return null; }',
    );
    const revalidateZeroLayout = write(
      "revalidate-zero-layout.tsx",
      "export const revalidate = 0; export default function Layout({ children }) { return children; }",
    );
    const edgePage = write(
      "edge-page.tsx",
      'export const runtime = "edge"; export default function Page() { return null; }',
    );
    const edgeLayout = write(
      "edge-layout.tsx",
      'export const runtime = "edge"; export default function Layout({ children }) { return children; }',
    );
    const mdxPage = write("mdx-page.mdx", "export const revalidate = 60;\n\n# Static\n");
    const mdxEdgePage = write("mdx-edge-page.mdx", 'export const runtime = "edge";\n\n# Edge\n');
    const handler = write("route.ts", "export function GET() { return new Response(); }");
    const panelSlot = (pagePath: string) => ({
      key: "panel@slot/@panel",
      name: "panel",
      ownerDir: tmpDir,
      ownerTreePath: "/slot",
      hasPage: true,
      pagePath,
      defaultPath: null,
      layoutPath: null,
      loadingPath: null,
      errorPath: null,
      interceptingRoutes: [],
      layoutIndex: 0,
      routeSegments: null,
    });
    const staticRoute = (pattern: string, overrides: Partial<AppRoute> = {}): AppRoute => ({
      ...minimalAppRoutes[0],
      pattern,
      patternParts: pattern.split("/").filter(Boolean),
      pagePath: staticPage,
      layouts: [],
      ...overrides,
    });
    const routes: AppRoute[] = [
      staticRoute("/static"),
      staticRoute("/café"),
      staticRoute("/isr", { pagePath: isrPage }),
      staticRoute("/force-dynamic", { pagePath: forceDynamicPage }),
      staticRoute("/revalidate-zero-layout", { layouts: [revalidateZeroLayout] }),
      staticRoute("/dynamic-slot", { parallelSlots: [panelSlot(forceDynamicPage)] }),
      // A layout-only route renders, and prerenders, its slot page.
      staticRoute("/slot-only", { pagePath: null, parallelSlots: [panelSlot(staticPage)] }),
      staticRoute("/edge", { pagePath: edgePage }),
      staticRoute("/edge-layout", { layouts: [edgeLayout] }),
      // MDX exports are read with the parser the prerender listing uses.
      staticRoute("/mdx", { pagePath: mdxPage }),
      staticRoute("/mdx-edge", { pagePath: mdxEdgePage }),
      // Intercepting trees never render for a direct request to the page.
      staticRoute("/sibling-intercept", {
        siblingIntercepts: [
          {
            convention: ".",
            targetPattern: "/sibling-intercept/photo",
            sourceMatchPattern: "/sibling-intercept",
            pagePath: forceDynamicPage,
            layoutPaths: [revalidateZeroLayout],
            params: [],
          },
        ],
      }),
      staticRoute("/blog/:slug", { isDynamic: true, params: ["slug"] }),
      staticRoute("/api", { pagePath: null, routePath: handler }),
    ];
    const expected = JSON.stringify([
      "/static",
      "/café",
      "/isr",
      "/slot-only",
      "/mdx",
      "/sibling-intercept",
    ]);
    const config = { readMdxEsm: await loadMdxEsmReader(process.cwd()) };
    expect(config.readMdxEsm).not.toBeNull();

    try {
      for (const code of [
        generateRscEntry(tmpDir, routes, null, [], null, "", false, config),
        generateAppRequestRscEntry(tmpDir, routes, null, [], null, "", false, config),
      ]) {
        expect(
          code.match(/^const __routeMatcher = __createAppRscRouteMatcher\(\w+, (.+)\);$/m)?.[1],
        ).toBe(expected);
        // The matcher answers another spelling of a page only once its
        // prerender is recorded, so each stage loads the records itself.
        expect(code).toContain('import "virtual:vinext-pregenerated-concrete-paths";');
        expect(code).toMatch(/^__initPregeneratedPathsFromGlobals\(\);$/m);
      }
    } finally {
      fs.rmSync(tmpDir, { force: true, recursive: true });
    }
  });

  it("preserves exact and generated metadata identities in the App request stage", () => {
    const code = generateAppRequestRscEntry("/tmp/test/app", minimalAppRoutes, null, [
      {
        type: "robots",
        isDynamic: true,
        filePath: "/tmp/test/app/robots.ts",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/robots.txt",
        contentType: "text/plain",
      },
      {
        type: "opengraph-image",
        isDynamic: true,
        filePath: "/tmp/test/app/blog/[slug]/opengraph-image.tsx",
        routePrefix: "/blog/[slug]",
        routeSegments: ["blog", "[slug]"],
        servedUrl: "/blog/[slug]/opengraph-image",
        contentType: "image/png",
      },
    ]);

    expect(() => parseAst(code)).not.toThrow();
    expect(code).toContain('"patternParts":null,"servedUrl":"/robots.txt"');
    expect(code).toContain('"patternParts":["blog",":slug","opengraph-image"]');
  });

  it("generates an App response graph without request handling or middleware", () => {
    const code = generateAppResponseRscEntry(
      "/tmp/test/app",
      minimalAppRoutes,
      "/tmp/test/middleware.ts",
      [],
      null,
      "",
      false,
    );

    expect(() => parseAst(code)).not.toThrow();
    expect(code).not.toContain("/tmp/test/middleware.ts");
    expect(code).not.toContain("createAppRscHandler");
    expect(code).toContain('import "virtual:vinext-pregenerated-concrete-paths";');
    expect(code).toContain("renderAppWorkerResponseStage as __renderAppWorkerResponseStage");
    expect(code).toContain("const __responseStageOptions = {");
    expect(code).toContain("__renderAppWorkerResponseStage(__responseStageOptions");
  });

  it("promotes interception-only RSC targets before not-found dispatch", () => {
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false);

    expect(code).toContain(
      "matchInterceptRoute(pathname, sourcePathname, interceptionId, acceptsSourceWithoutSlot)",
    );
    expect(code).toContain("hasInterceptionId(interceptionId)");
    expect(code).toContain("return __routeMatcher.hasInterceptionId(interceptionId)");
    expect(code).toContain(
      "const intercept = findIntercept(pathname, sourcePathname, interceptionId, acceptsSourceWithoutSlot)",
    );
    expect(code).toContain("interceptionSourceIsConcrete: intercept.sourceRouteIsConcrete");
    expect(code).toContain("interceptionSourceLacksSlot: intercept.sourceRouteLacksSlot");
    expect(
      code.match(
        /findIntercept\(\s*interceptionPathname,\s*interceptionContext,\s*interceptionId,?\s*\)/g,
      ),
    ).toHaveLength(2);
    expect(code).toContain("const route = routes[intercept.sourceRouteIndex]");
    expect(code).toContain("params: pickParams(route, intercept.sourceMatchedParams)");
    expect(code).toContain(
      "const authorizationRoute = routes[intercept.authorizationSourceRouteIndex]",
    );
    expect(code).toContain(
      "authorizationParams: pickParams(authorizationRoute, intercept.authorizationSourceParams)",
    );
  });

  it("guards a Node server build against loading in workerd, before any other import (#3185)", async () => {
    const guarded = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false, {
      nodeServerBuild: true,
    });
    const guardImport = guarded.indexOf("/node-build-workerd-guard.js");
    expect(guardImport).toBeGreaterThanOrEqual(0);
    expect(guardImport).toBeLessThan(guarded.indexOf("/server-globals.js"));
    // Nothing is imported above the guard's own `import "…/node-build-workerd-guard.js"`
    // line, which starts where the line holding its path does.
    const guardLineStart = guarded.lastIndexOf("\n", guardImport) + 1;
    expect(guarded.slice(guardLineStart, guardImport)).toMatch(/^import "/);
    expect(guarded.slice(0, guardLineStart).match(/^import /gm)).toBeNull();

    for (const code of [
      generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false),
      generateRscEntry(
        "/tmp/test/app",
        minimalAppRoutes,
        null,
        [],
        null,
        "",
        false,
        { nodeServerBuild: true },
        null,
        true,
      ),
    ]) {
      expect(code).not.toContain("node-build-workerd-guard");
    }

    // The guard names the fix in workerd, and stays inert on Node.
    const guard = await import("../packages/vinext/src/server/node-build-workerd-guard.js");
    expect(guard.isRunningInWorkerd()).toBe(false);
    vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    try {
      expect(guard.isRunningInWorkerd()).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(guard.NODE_BUILD_IN_WORKERD_MESSAGE).toContain("add cloudflare() to vite.config");
  });

  it("installs server globals before App Router user modules are imported", () => {
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false);

    const globalsImportIndex = code.indexOf("/server-globals.js");
    // The root page is a static route, so it is emitted as a lazy loader
    // (`const load_N = () => import(...)`) rather than a static `import * as`.
    const firstUserImportIndex = code.search(
      /const load_\d+ = \(\) => import\("\/tmp\/test\/app\/page\.tsx"\);/,
    );

    expect(globalsImportIndex).toBeGreaterThanOrEqual(0);
    expect(firstUserImportIndex).toBeGreaterThanOrEqual(0);
    expect(globalsImportIndex).toBeLessThan(firstUserImportIndex);
  });

  it("generateRscEntry decides rewritten metadata paths from the loaded route modules", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-entry-metadata-"));
    const filePath = path.join(tmpDir, "sitemap.ts");
    fs.writeFileSync(filePath, "export default function sitemap() { return []; }");
    const metadataRoutes: MetadataFileRoute[] = [
      {
        type: "sitemap",
        isDynamic: true,
        filePath,
        routePrefix: "",
        servedUrl: "/sitemap.xml",
        contentType: "application/xml",
      },
    ];

    try {
      const code = generateRscEntry(
        "/tmp/test/app",
        minimalAppRoutes,
        null,
        metadataRoutes,
        null,
        "",
        false,
      );
      expect(code).toContain(
        "async metadataRouteAnswersPath(pathname) {\n    const { metadataRouteAnswersRewrittenPath: __metadataRouteAnswersRewrittenPath } =\n      await __loadMetadataRouteResponse();\n    return __metadataRouteAnswersRewrittenPath(metadataRoutes, pathname);",
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("generateRscEntry fails with a path-specific error when a static metadata file cannot be read", () => {
    const metadataRoutes: MetadataFileRoute[] = [
      {
        type: "icon",
        isDynamic: false,
        filePath: "/tmp/test/app/missing-icon.png",
        routePrefix: "",
        servedUrl: "/icon.png",
        contentType: "image/png",
      },
    ];

    expect(() =>
      generateRscEntry("/tmp/test/app", minimalAppRoutes, null, metadataRoutes, null, "", false),
    ).toThrow("[vinext] Failed to read metadata route file /tmp/test/app/missing-icon.png");
  });

  it("generateRscEntry fails with a path-specific error when a dynamic metadata file hash cannot be read", () => {
    const metadataRoutes: MetadataFileRoute[] = [
      {
        type: "icon",
        isDynamic: true,
        filePath: "/tmp/test/app/missing-icon.tsx",
        routePrefix: "",
        servedUrl: "/icon",
        contentType: "image/png",
      },
    ];

    expect(() =>
      generateRscEntry("/tmp/test/app", minimalAppRoutes, null, metadataRoutes, null, "", false),
    ).toThrow("[vinext] Failed to read metadata route file /tmp/test/app/missing-icon.tsx");
  });

  it("generateRscEntry fails with a path-specific error when static image dimensions cannot be read", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-entry-metadata-"));
    const filePath = path.join(tmpDir, "icon.png");
    fs.writeFileSync(filePath, "not a png");
    const metadataRoutes: MetadataFileRoute[] = [
      {
        type: "icon",
        isDynamic: false,
        filePath,
        routePrefix: "",
        servedUrl: "/icon.png",
        contentType: "image/png",
      },
    ];

    try {
      expect(() =>
        generateRscEntry("/tmp/test/app", minimalAppRoutes, null, metadataRoutes, null, "", false),
      ).toThrow(`[vinext] Failed to read metadata image dimensions for ${filePath} (/icon.png)`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("generateRscEntry does not read image dimensions for static text metadata files", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-entry-metadata-"));
    const filePath = path.join(tmpDir, "manifest.json");
    fs.writeFileSync(filePath, JSON.stringify({ name: "test" }));
    const metadataRoutes: MetadataFileRoute[] = [
      {
        type: "manifest",
        isDynamic: false,
        filePath,
        routePrefix: "",
        servedUrl: "/manifest.webmanifest",
        contentType: "application/manifest+json",
      },
    ];

    try {
      expect(() =>
        generateRscEntry("/tmp/test/app", minimalAppRoutes, null, metadataRoutes, null, "", false),
      ).not.toThrow();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("generateRscEntry passes the ISR cache's shell reads to App page dispatch", () => {
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false);

    expect(code).toContain("isrGetReadsFallbackShells: __isrGetReadsFallbackShells(),");
    expect(code).toContain("isrPageReadsFindOwnShells: __isrPageReadsFindOwnShells(),");
  });

  it("generateRscEntry delegates App Router request handling to the typed helper", () => {
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false);

    expect(code).toContain(
      'import { createAppRscHandler } from "vinext/server/app-rsc-combined-handler";',
    );
    expect(code).toContain("const __appRscHandler = createAppRscHandler({");
    expect(code).toContain("assetPrefix: __assetPrefix,");
    expect(code).toContain("export default __appRscHandler;");
    expect(code).not.toContain("computeRscCacheBustingSearchParam(");
  });

  it("keeps the request that starts hybrid Pages initialization alive until it settles", () => {
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false, {
      hasPagesDir: true,
    });

    expect(code).toContain("__hybridPagesApplication ??= __shareIsolatePromise((async () => {");
    expect(code).toContain("await __pagesEntry.__ensureInstrumentation?.(ctx);");
    expect(code).toContain("})(), ctx);");
  });

  it("matches hybrid Pages routes against the initialized Pages application", () => {
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false, {
      hasPagesDir: true,
    });

    expect(() => parseAst(code)).not.toThrow();
    expect(code).toContain(
      "async matchPagesRoute(pathname, request) {\n    return __matchPagesFallbackRoute(await __ensureHybridPagesApplication(), pathname, request);",
    );
  });

  // Ported from Next.js: test/e2e/app-dir/instrumentation-order/instrumentation-order.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/instrumentation-order/instrumentation-order.test.ts
  it("registers Node instrumentation before App Router user modules", () => {
    const instrumentationPath = "/tmp/test/instrumentation.ts";
    const code = generateRscEntry(
      "/tmp/test/app",
      minimalAppRoutes,
      null,
      [],
      null,
      "",
      false,
      { nodeOpenTelemetryLoader: true },
      instrumentationPath,
    );

    const loaderIndex = code.indexOf(
      '__registerOpenTelemetryLoader("@opentelemetry/instrumentation/hook.mjs"',
    );
    const registrationIndex = code.indexOf("await __ensureInstrumentationRegistered(");
    const userModuleIndex = code.indexOf("mod_0 = await import(");

    expect(loaderIndex).toBeGreaterThanOrEqual(0);
    expect(registrationIndex).toBeGreaterThan(loaderIndex);
    expect(userModuleIndex).toBeGreaterThan(registrationIndex);
    expect(code).toContain("async function __initializeApplication()");
    expect(code).toContain(
      "return __applicationInitialization ??= __shareIsolatePromise(__initializeApplication(), ctx)",
    );
    expect(code).not.toContain("const mod_0 = await import(");
    expect(
      generateRscEntry(
        "/tmp/test/app",
        minimalAppRoutes,
        null,
        [],
        null,
        "",
        false,
        {},
        instrumentationPath,
      ),
    ).not.toContain("node:module");
  });

  it("generateRscEntry only includes the App middleware runtime when middleware exists", () => {
    const withoutMiddleware = generateRscEntry(
      "/tmp/test/app",
      minimalAppRoutes,
      null,
      [],
      null,
      "",
      false,
    );
    const withMiddleware = generateRscEntry(
      "/tmp/test/app",
      minimalAppRoutes,
      "/tmp/test/middleware.ts",
      [],
      null,
      "",
      false,
    );

    expect(withoutMiddleware).not.toContain("app-middleware.js");
    expect(withoutMiddleware).not.toContain("runMiddleware(");
    expect(withMiddleware).toContain("app-middleware.js");
    expect(withMiddleware).toContain(
      "runMiddleware({ cleanPathname, context, externalRewriteRequest, hadBasePath",
    );
    expect(withMiddleware).toContain("return __applyAppMiddleware({");
    expect(withMiddleware).toContain("hadBasePath,");
    expect(withMiddleware).toContain("externalRewriteRequest,");
    expect(withMiddleware).toContain("middlewareRequest,");
    expect(withMiddleware).toContain("validateExternalRewriteRequest,");
  });

  it("generateRscEntry only includes the PPR runtime when Cache Components is enabled", () => {
    const withoutCacheComponents = generateRscEntry(
      "/tmp/test/app",
      minimalAppRoutes,
      null,
      [],
      null,
      "",
      false,
    );
    const withCacheComponents = generateRscEntry(
      "/tmp/test/app",
      minimalAppRoutes,
      null,
      [],
      null,
      "",
      false,
      { cacheComponents: true },
    );

    expect(withoutCacheComponents).not.toContain("app-page-ppr-runtime.js");
    expect(withoutCacheComponents).not.toContain("createPprFallbackShells(route, params)");
    expect(withoutCacheComponents).toContain("pprRuntime: undefined");
    expect(withCacheComponents).toContain("app-page-ppr-runtime.js");
    expect(withCacheComponents).toContain("createPprFallbackShells(route, params)");
    expect(withCacheComponents).toContain("pprRuntime: __appPagePprRuntime");
  });

  it("generateRscEntry only includes metadata route response handling when routes exist", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-entry-metadata-runtime-"));
    const filePath = path.join(tmpDir, "sitemap.ts");
    fs.writeFileSync(filePath, "export default function sitemap() { return []; }");

    try {
      const withoutMetadataRoutes = generateRscEntry(
        "/tmp/test/app",
        minimalAppRoutes,
        null,
        [],
        null,
        "",
        false,
      );
      const withMetadataRoutes = generateRscEntry(
        "/tmp/test/app",
        minimalAppRoutes,
        null,
        [
          {
            type: "sitemap",
            isDynamic: true,
            filePath,
            routePrefix: "",
            servedUrl: "/sitemap.xml",
            contentType: "application/xml",
          },
        ],
        null,
        "",
        false,
      );

      expect(withoutMetadataRoutes).not.toContain("metadata-route-response.js");
      expect(withoutMetadataRoutes).not.toContain("file-based-metadata.js");
      expect(withoutMetadataRoutes).not.toContain(
        "handleMetadataRouteRequest(cleanPathname, routePathname)",
      );
      expect(withMetadataRoutes).toContain("metadata-route-response.js");
      expect(withMetadataRoutes).toContain("file-based-metadata.js");
      expect(withMetadataRoutes).toContain("applyFileBasedMetadata: __applyFileBasedMetadata");
      expect(withMetadataRoutes).toContain(
        "handleMetadataRouteRequest(cleanPathname, routePathname)",
      );
      expect(withMetadataRoutes).toContain("await __loadMetadataRouteResponse()");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("generateRscEntry defers route-handler and server-action runtimes", () => {
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false);
    const routeCode = generateRscEntry(
      "/tmp/test/app",
      [
        {
          ...minimalAppRoutes[0],
          pagePath: null,
          routePath: "/tmp/test/app/api/route.ts",
        },
      ],
      null,
      [],
      null,
      "",
      false,
    );

    expect(code).not.toContain("app-route-request-built-ins.js");
    expect(routeCode.indexOf("app-route-request-built-ins.js")).toBeLessThan(
      routeCode.indexOf("/tmp/test/app/api/route.ts"),
    );
    // Loaders are memoized so a hot route does not re-run module resolution on
    // every request (cloudflare/vinext#2663).
    expect(code).toContain(
      'const __loadAppRouteHandlerDispatch = __memoizeModuleLoader(() => import("',
    );
    expect(code).toContain(
      'const __loadAppServerActionExecution = __memoizeModuleLoader(() => import("',
    );
    expect(code).toContain("/utils/memoize-module-loader.js");
    expect(code).toContain("/server/app-server-action-execution.js");
    expect(code).toContain("/server/app-action-forwarding.js");
    expect(code).not.toContain('import("vinext/internal/server/');
    expect(code).toContain("await __loadAppRouteHandlerDispatch()");
    expect(code).toContain("await __loadAppServerActionExecution()");
    expect(code).not.toMatch(/import \{\s*dispatchAppRouteHandler as __dispatchAppRouteHandler,/);
    expect(code).not.toMatch(
      /import \{\s*handleProgressiveServerActionRequest as __handleProgressiveServerActionRequest,/,
    );
  });

  it("generateRscEntry memoizes the SSR entry load in production builds only", () => {
    // Ported from cloudflare/vinext#2663. The SSR entry bundles user code, so
    // dev must keep the module runner's re-import for HMR; production memoizes it.
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false);

    expect(code).toContain(
      "const __loadSsrModuleInProduction = __memoizeModuleLoader(() => __loadSsrEntry());",
    );
    expect(code).toContain("if (!import.meta.env.PROD) return __loadSsrEntry();");
    expect(code).toContain("return __loadSsrModule();");
    expect(code).not.toMatch(/return __loadSsrEntry\(\);\n\s+\},/);
  });

  it("generateRscEntry leaves plugin-rsc's loadModule call to a module of its own", () => {
    // plugin-rsc tokenizes and source-maps every module that names
    // `import.meta.viteRsc.loadModule`; the generated entry, which grows with
    // the app's routes, must not be one of them.
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false, {
      hasPagesDir: true,
    });

    expect(code).not.toContain("import.meta.viteRsc.loadModule");
    expect(code).toMatch(
      /import \{ loadSsrEntry as __loadSsrEntry \} from "[^"]*\/server\/app-rsc-load-ssr-entry\.(?:js|ts)";/,
    );
    expect(code).toContain("const __pagesEntry = await __loadSsrEntry();");
  });

  it("generateRscEntry delegates action forwarding to the typed runtime", () => {
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false);

    expect(code).toContain("const __loadAppActionForwarding = __memoizeModuleLoader(() => import(");
    expect(code).toContain("forwardServerActionIfNeeded: __forwardServerActionIfNeeded");
    expect(code).toContain("await __forwardServerActionIfNeeded({");
    expect(code).toContain(
      'import __vinextActionOwners from "virtual:vinext-action-owner-manifest";',
    );
    expect(code).toContain("function __VINEXT_ACTION_OWNERS() { return __vinextActionOwners; }");
    expect(code).not.toContain("next/dist/server/web/spec-extension/cookies");
    expect(code).not.toContain("function __mergeActionForwardCookies");
    expect(code).not.toContain("const __ACTION_FORWARD_FORBIDDEN_HEADERS");
  });

  it("generateRscEntry disables action forwarding when ownership is unavailable", () => {
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false, {
      actionOwners: null,
    });

    expect(code).toContain("function __VINEXT_ACTION_OWNERS() { return null; }");
    expect(code).not.toContain("virtual:vinext-action-owner-manifest");
  });

  // Ported from cloudflare/vinext#2935 (@james-elicx).
  it("maps canonical client action ids to the matched edge route runtime", () => {
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false, {
      serverActionRuntimeMap: { "canonical-reference": "edge-reference" },
    });

    expect(code).toContain(
      'const __serverActionRuntimeMap = {"canonical-reference":"edge-reference"}',
    );
    expect(code).toContain(
      "__resolveServerActionRuntimeId(\n            actionReferenceId,\n            __actionIsEdgeRuntime,",
    );
    expect(code).toContain("__serverActionRuntimeMap,\n            import.meta.env.DEV,");
  });

  it("generateRscEntry omits server action imports when no server references were found", () => {
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false, {
      hasServerActions: false,
    });

    expect(code).not.toContain('"@vitejs/plugin-rsc/rsc"');
    // Segment data collection still decodes client references through the
    // server require, which only that import would install.
    expect(code).toContain("__setRequireModule({");
    expect(code).not.toContain("app-server-action-execution.js");
    expect(code).not.toContain("decodeAction,");
    expect(code).not.toContain("decodeFormState,");
    expect(code).not.toContain("decodeReply,");
    expect(code).not.toContain("loadServerAction,");
    expect(code).not.toContain("createTemporaryReferenceSet,");
    expect(code).not.toContain("handleProgressiveActionRequest({");
    expect(code).not.toContain("handleServerActionRequest({");
    expect(code).not.toContain("app-action-forwarding.js");
  });

  it("generateRscEntry passes parallel route segment config into App page dispatch", () => {
    // Ported from Next.js: test/e2e/app-dir/segment-cache/staleness/segment-cache-per-page-dynamic-stale-time.test.ts
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false);

    expect(code).toContain(
      "parallelSegments: Object.values(route.slots ?? {}).flatMap((slot) => [",
    );
    expect(code).toContain(
      "parallelPages: Object.values(route.slots ?? {}).map((slot) => slot.page ?? slot.default)",
    );
    expect(code).toContain("parallelBranches: Object.values(route.slots ?? {}).map((slot) => ({");
    expect(code).toContain("paramNames: slot.slotParamNames");
    expect(code).toContain("patternParts: slot.slotPatternParts");
    expect(code).toContain("layout: slot.layout");
    expect(code).toContain("configLayouts: slot.configLayouts");
    expect(code).toContain("configLayoutTreePositions: slot.configLayoutTreePositions");
    expect(code).toContain("routeSegments: slot.routeSegments");
    expect(code).toContain("routePatternParts: route.patternParts");
    expect(code).toContain("slot.page ?? slot.default");
    expect(code).toContain("...(slot.configLayouts ?? [])");
    expect(code).toContain("interceptLayoutSegments:");
    expect(code).toContain("interceptBranchSegments:");
    expect(code).toContain("dynamicStaleTimeSeconds: __segmentConfig.dynamicStaleTimeSeconds");
    expect(code).toContain("? __isEdgeRuntime(__resolveRouteRuntime(__actionMatch.route))");
    expect(code).toContain(
      "const __isEdge = route ? __isEdgeRuntime(__resolveRouteRuntime(route))",
    );
  });

  it("generateRscEntry threads globalNotFoundPath from config into the fallback renderer", () => {
    // The generated entry's createAppFallbackRenderer call must receive a
    // loader so route-miss 404s can render app/global-not-found.tsx standalone.
    //
    // The loader is a dynamic `import()` (not a static `import * as`) so the
    // bundler emits global-not-found.tsx in its own JS+CSS chunk. Without that
    // isolation, the CSS minifier (lightningcss) drops overlapping declarations
    // between the root layout's CSS and global-not-found's CSS, breaking the
    // cascade for route-miss 404s.
    // See packages/vinext/src/entries/app-rsc-entry.ts and
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/global-not-found
    // See Next.js test: test/e2e/app-dir/initial-css-order/initial-css-order.test.ts
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false, {
      globalNotFound: true,
      globalNotFoundPath: "/tmp/test/app/global-not-found.tsx",
    });

    // Loader uses dynamic `import()` — NOT a static `import * as`.
    expect(code).toContain('() => import("/tmp/test/app/global-not-found.tsx")');
    expect(code).not.toContain('from "/tmp/test/app/global-not-found.tsx"');
    // The renderer is wired with the loader binding (not just `null`).
    expect(code).toContain("loadGlobalNotFoundModule: __loadGlobalNotFoundModule");
    expect(code).not.toContain("const __loadGlobalNotFoundModule = null;");
  });

  it("generateRscEntry emits a null global-not-found loader when no path is provided", () => {
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false, {
      globalNotFound: true,
    });

    expect(code).toContain("const __loadGlobalNotFoundModule = null;");
    expect(code).toContain("globalNotFoundEnabled: true");
    expect(code).not.toContain("global-not-found.tsx");
  });

  it("generateRscEntry ignores global-not-found modules when the feature is disabled", () => {
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false, {
      globalNotFound: false,
      globalNotFoundPath: "/tmp/test/app/global-not-found.tsx",
    });

    expect(code).toContain("const __loadGlobalNotFoundModule = null;");
    expect(code).toContain("globalNotFoundEnabled: false");
    expect(code).not.toContain("global-not-found.tsx");
  });

  it("generateRscEntry delegates React Flight preload hint normalization", () => {
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false);

    expect(code).toContain("createRscRenderer");
    expect(code).toContain("const renderToReadableStream = createRscRenderer(");
    expect(code).not.toContain("const _hlFixRe =");
  });
});

// ── Pages Router entry template runtime bootstrap ─────────────────────

describe("Pages Router entry template", () => {
  it("embeds only client-safe rewrite data in the Pages browser entry", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-client-rewrites-"));

    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );

      const code = await generateClientEntry(
        pagesDir,
        await resolveNextConfig({
          rewrites: async () => ({
            afterFiles: [
              {
                source: "/conditional",
                destination: "/about",
                has: [{ type: "query", key: "preview", value: "1" }],
              },
            ],
            beforeFiles: [
              {
                source: "/external",
                destination: "https://internal.example/proxy?token=external-destination-canary",
              },
              {
                source: "/header",
                destination: "/header-target-canary",
                has: [{ type: "header", key: "x-origin-auth", value: "header-secret-canary" }],
              },
            ],
            fallback: [
              {
                source: "/missing-cookie",
                destination: "/about",
                missing: [{ type: "cookie", key: "session", value: "missing-condition-canary" }],
              },
              {
                source: "/cookie",
                destination: "/cookie-target-canary",
                has: [{ type: "cookie", key: "internal-access", value: "cookie-secret-canary" }],
              },
            ],
          }),
        }),
        createValidFileMatcher(),
      );

      expect(code).toContain('"source":"/conditional","destination":"/about"');
      expect(code).toContain('"has":[{"type":"query","key":"preview","value":"1"}]');
      expect(code).toContain('"requiresServerEvaluation":true');
      expect(code).not.toContain("internal.example");
      expect(code).not.toContain("external-destination-canary");
      expect(code).not.toContain("missing-condition-canary");
      expect(code).not.toContain("header-target-canary");
      expect(code).not.toContain("header-secret-canary");
      expect(code).not.toContain("cookie-target-canary");
      expect(code).not.toContain("cookie-secret-canary");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("embeds only client-safe redirect data in the Pages browser entry", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-client-redirects-"));

    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );

      const code = await generateClientEntry(
        pagesDir,
        await resolveNextConfig({
          redirects: async () => [
            {
              source: "/conditional",
              destination: "/about",
              permanent: false,
              has: [{ type: "query", key: "preview", value: "1" }],
            },
            {
              source: "/header",
              destination: "/header-target-canary",
              permanent: false,
              has: [
                { type: "query", key: "from", value: "nav" },
                { type: "header", key: "x-origin-auth", value: "header-secret-canary" },
              ],
            },
            {
              source: "/cookie",
              destination: "/cookie-target-canary",
              permanent: true,
              has: [{ type: "cookie", key: "internal-access", value: "cookie-secret-canary" }],
            },
            {
              source: "/missing-cookie",
              destination: "/missing-target-canary",
              permanent: false,
              missing: [{ type: "cookie", key: "session", value: "missing-condition-canary" }],
            },
          ],
        }),
        createValidFileMatcher(),
      );

      const published = JSON.parse(code.match(/window\.__VINEXT_CLIENT_REDIRECTS__ = (.*);\n/)![1]);
      expect(published).toEqual([
        {
          source: "/conditional",
          has: [{ type: "query", key: "preview", value: "1" }],
          destination: "/about",
          permanent: false,
        },
        {
          source: "/header",
          has: [{ type: "query", key: "from", value: "nav" }],
          requiresServerEvaluation: true,
        },
        { source: "/cookie", requiresServerEvaluation: true },
        { source: "/missing-cookie", requiresServerEvaluation: true },
      ]);
      expect(code).not.toContain("x-origin-auth");
      expect(code).not.toContain("header-secret-canary");
      expect(code).not.toContain("header-target-canary");
      expect(code).not.toContain("internal-access");
      expect(code).not.toContain("cookie-secret-canary");
      expect(code).not.toContain("cookie-target-canary");
      expect(code).not.toContain("missing-condition-canary");
      expect(code).not.toContain("missing-target-canary");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Ported from Next.js: test/e2e/app-dir/pages-prefetch-as-app-route-i18n/pages-prefetch-as-app-route-i18n.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/pages-prefetch-as-app-route-i18n/pages-prefetch-as-app-route-i18n.test.ts
  it("publishes client router filter redirects only with experimental.clientRouterFilterRedirects", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-filter-redirects-"));
    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );
      const redirects = async () => [
        { source: "/fr/legacy", destination: "/fr", permanent: false, locale: false as const },
      ];
      const i18n = { locales: ["en", "fr"], defaultLocale: "en" };

      const enabled = await generateClientEntry(
        pagesDir,
        await resolveNextConfig({
          i18n,
          experimental: { clientRouterFilterRedirects: true },
          redirects,
        }),
        createValidFileMatcher(),
      );
      expect(enabled).toContain(
        'window.__VINEXT_CLIENT_ROUTER_FILTER_REDIRECTS__ = ["/fr/legacy"];\n',
      );

      const disabled = await generateClientEntry(
        pagesDir,
        await resolveNextConfig({ i18n, redirects }),
        createValidFileMatcher(),
      );
      expect(disabled).not.toContain("__VINEXT_CLIENT_ROUTER_FILTER_REDIRECTS__");
      expect(disabled).not.toContain("__VINEXT_CLIENT_ROUTER_FILTER_DISABLED__");

      // `experimental.clientRouterFilter: false` turns the whole filter off,
      // redirect sources included (Next.js build/define-env.ts:245).
      const filterOff = await generateClientEntry(
        pagesDir,
        await resolveNextConfig({
          i18n,
          experimental: { clientRouterFilter: false, clientRouterFilterRedirects: true },
          redirects,
        }),
        createValidFileMatcher(),
      );
      expect(filterOff).toContain("window.__VINEXT_CLIENT_ROUTER_FILTER_DISABLED__ = true;\n");
      expect(filterOff).not.toContain("__VINEXT_CLIENT_ROUTER_FILTER_REDIRECTS__");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("embeds the build-time public-file inventory", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-public-entry-"));
    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );

      const code = await generateServerEntry(
        pagesDir,
        await resolveNextConfig({}),
        createValidFileMatcher(),
        null,
        null,
        ["/static.txt"],
      );

      expect(code).toContain('export const publicFiles = new Set(["/static.txt"]);');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.each([
    ["server", generateServerEntry],
    ["request-stage", generatePagesRequestEntry],
  ] as const)(
    "reports trusted _next/data classification from URL normalization in the %s entry",
    async (_, generate) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-data-entry-"));
      const pagesDir = path.join(tmpDir, "pages");
      const middlewarePath = path.join(tmpDir, "middleware.ts");

      try {
        fs.mkdirSync(pagesDir, { recursive: true });
        fs.writeFileSync(
          path.join(pagesDir, "index.tsx"),
          "export default function Page() { return null; }",
        );
        fs.writeFileSync(
          middlewarePath,
          'export function middleware() { return new Response(null, { headers: { "x-middleware-next": "1" } }); }',
        );

        const code = await generate(
          pagesDir,
          await resolveNextConfig({
            basePath: "/root",
            generateBuildId: () => "test-build-id",
            skipProxyUrlNormalize: true,
          }),
          createValidFileMatcher(),
          middlewarePath,
          null,
        );

        expect(code).toContain("export function normalizeDataRequest(request)");
        // The Worker request stage strips basePath before calling it, so it must
        // not strip it again.
        expect(code).toContain(
          'buildId,\n    "",\n    __shouldAddTrailingSlashToPagesDataPath(\n      hasMiddleware,\n      vinextConfig.trailingSlash,\n      vinextConfig.skipProxyUrlNormalize',
        );
        expect(code).toContain("export const hasMiddleware = true");
        expect(code).toContain('"skipProxyUrlNormalize":true');
        expect(code).not.toContain('request.headers.get("x-nextjs-data")');
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it("installs server globals before Pages Router user modules are imported", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-entry-"));
    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );

      const code = await generateServerEntry(
        pagesDir,
        await resolveNextConfig({}),
        createValidFileMatcher(),
        null,
        null,
      );

      expect(code).toContain("export const hasMiddleware = false");
      expect(code).toMatch(
        /wrapWithRouterContext: typeof wrapWithRouterContext[\s\S]*?router: Router,/,
      );
      const globalsImportIndex = code.indexOf("/server-globals.js");
      const firstUserImportIndex = code.indexOf(
        `import * as page_0 from ${JSON.stringify(toSlash(path.join(pagesDir, "index.tsx")))}`,
      );

      expect(globalsImportIndex).toBeGreaterThanOrEqual(0);
      expect(firstUserImportIndex).toBeGreaterThanOrEqual(0);
      expect(globalsImportIndex).toBeLessThan(firstUserImportIndex);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("imports Pages root components in _document > _app > page order", async () => {
    // Ported from cloudflare/vinext#2560 and Next.js:
    // test/e2e/app-document-import-order/app-document-import-order.test.ts
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-import-order-entry-"));
    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "_document.tsx"),
        "export default function Document() { return null; }",
      );
      fs.writeFileSync(
        path.join(pagesDir, "_app.tsx"),
        "export default function App() { return null; }",
      );
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );

      const code = await generateServerEntry(
        pagesDir,
        await resolveNextConfig({}),
        createValidFileMatcher(),
        null,
        null,
      );

      const documentImportIndex = code.indexOf(
        `import { default as DocumentComponent } from ${JSON.stringify(path.join(pagesDir, "_document.tsx"))}`,
      );
      const appImportIndex = code.indexOf(
        `import { default as AppComponent } from ${JSON.stringify(path.join(pagesDir, "_app.tsx"))}`,
      );
      const pageImportIndex = code.indexOf(
        `import * as page_0 from ${JSON.stringify(path.join(pagesDir, "index.tsx"))}`,
      );

      expect(documentImportIndex).toBeGreaterThanOrEqual(0);
      expect(appImportIndex).toBeGreaterThan(documentImportIndex);
      expect(pageImportIndex).toBeGreaterThan(appImportIndex);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("precomputes Pages route dataKind in the server entry", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-data-kind-entry-"));
    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export function getStaticProps() { return { props: {} }; } export default function Page() { return null; }",
      );
      fs.writeFileSync(
        path.join(pagesDir, "ssr.tsx"),
        "export function getServerSideProps() { return { props: {} }; } export default function Page() { return null; }",
      );
      fs.writeFileSync(
        path.join(pagesDir, "plain.tsx"),
        "export default function Page() { return null; }",
      );

      const code = await generateServerEntry(
        pagesDir,
        await resolveNextConfig({}),
        createValidFileMatcher(),
        null,
        null,
      );

      expect(code).toContain('pattern: "/",');
      expect(code).toContain('dataKind: "static"');
      expect(code).toContain('pattern: "/ssr",');
      expect(code).toContain('dataKind: "server"');
      expect(code).toContain('pattern: "/plain",');
      expect(code).toContain('dataKind: "none"');
      expect(code).toContain("return __getRuntimePagesDataKind(match.route.module, AppComponent);");
      expect(code).not.toContain("typeof page_");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Next.js serves a page without data functions as one static file only when
  // neither it nor a custom _app defines getInitialProps:
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/build/utils.ts
  it.each([
    ["server", generateServerEntry],
    ["request-stage", generatePagesRequestEntry],
  ] as const)(
    "marks Pages routes whose getInitialProps runs in the %s entry",
    async (_, generate) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-initial-props-"));
      const pagesDir = path.join(tmpDir, "pages");
      const routeFlag = (code: string, pattern: string) =>
        code.match(new RegExp(`pattern: "${pattern}",[^\\n]*runsInitialProps: (true|false)`))?.[1];
      const entry = async () =>
        generate(pagesDir, await resolveNextConfig({}), createValidFileMatcher(), null, null);

      try {
        fs.mkdirSync(pagesDir, { recursive: true });
        fs.writeFileSync(
          path.join(pagesDir, "gsp.tsx"),
          "export function getStaticProps() { return { props: {} }; } export default function Page() { return null; }",
        );
        fs.writeFileSync(
          path.join(pagesDir, "plain.tsx"),
          "export default function Page() { return null; }",
        );
        fs.writeFileSync(
          path.join(pagesDir, "assigned.tsx"),
          "function Page() { return null; } Page.getInitialProps = () => ({}); export default Page;",
        );
        fs.writeFileSync(
          path.join(pagesDir, "class.tsx"),
          "export default class Page { static async getInitialProps() { return {}; } render() { return null; } }",
        );

        const withoutApp = await entry();
        expect(routeFlag(withoutApp, "/gsp")).toBe("false");
        expect(routeFlag(withoutApp, "/plain")).toBe("false");
        expect(routeFlag(withoutApp, "/assigned")).toBe("true");
        expect(routeFlag(withoutApp, "/class")).toBe("true");

        fs.writeFileSync(
          path.join(pagesDir, "_app.tsx"),
          "function App({ Component, pageProps }) { return <Component {...pageProps} />; } App.getInitialProps = async () => ({ pageProps: {} }); export default App;",
        );
        const withApp = await entry();
        expect(routeFlag(withApp, "/gsp")).toBe("false");
        expect(routeFlag(withApp, "/plain")).toBe("true");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it("keeps user page and API modules out of the Pages request-stage entry", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-request-stage-"));
    const pagesDir = path.join(tmpDir, "pages");
    const middlewarePath = path.join(tmpDir, "middleware.ts");
    const instrumentationPath = path.join(tmpDir, "instrumentation.ts");

    try {
      fs.mkdirSync(path.join(pagesDir, "api"), { recursive: true });
      const pagePath = path.join(pagesDir, "index.tsx");
      const apiPath = path.join(pagesDir, "api", "hello.ts");
      const documentPath = path.join(pagesDir, "_document.tsx");
      fs.writeFileSync(
        pagePath,
        "export function getStaticProps() { return { props: {} }; } export default function Page() { return null; }",
      );
      fs.writeFileSync(apiPath, "export default function handler() {};");
      // Next.js exposes req/res to custom Document getInitialProps for SSG
      // renders because getStaticProps pages are not automatic exports.
      // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/render.tsx
      fs.writeFileSync(
        documentPath,
        "const Document = Object.assign(() => null, { getInitialProps: async () => ({ html: '' }) }); export default Document;",
      );
      fs.writeFileSync(middlewarePath, "export function middleware() {};");
      fs.writeFileSync(instrumentationPath, "export function register() {};");

      const code = await generatePagesRequestEntry(
        pagesDir,
        await resolveNextConfig({ generateBuildId: () => "split-build" }),
        createValidFileMatcher(),
        middlewarePath,
        instrumentationPath,
        ["/public.txt"],
      );

      // The build ID comes from the server define, never a literal (#5140).
      expect(code).toContain("export const buildId = process.env.__VINEXT_BUILD_ID ?? null");
      expect(code).not.toContain('"split-build"');
      expect(code).toContain("export const hasRequestAwareDocument = true");
      expect(code).toContain('dataKind: "static"');
      expect(code).toContain('pattern: "/api/hello"');
      expect(code).toContain("export function matchApiRoute(url, request)");
      expect(code).toContain('export const publicFiles = new Set(["/public.txt"])');
      expect(code).toContain(JSON.stringify(middlewarePath));
      expect(code).not.toContain(JSON.stringify(pagePath));
      expect(code).not.toContain(JSON.stringify(apiPath));
      expect(code).not.toContain(JSON.stringify(documentPath));
      expect(code).not.toContain("react-dom/server.edge");
      expect(code).not.toContain("createPagesPageHandler");
      expect(code).not.toContain("handlePagesApiRoute");
      expect(code).toContain(
        `await __ensureInstrumentationRegistered(_instrumentation, ${JSON.stringify(instrumentationPath)})`,
      );
      expect(code).not.toContain("await _instrumentation.register()");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps middleware out of the Pages response-stage entry", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-response-stage-"));
    const pagesDir = path.join(tmpDir, "pages");
    const middlewarePath = path.join(tmpDir, "middleware.ts");
    const instrumentationPath = path.join(tmpDir, "instrumentation.ts");

    try {
      fs.mkdirSync(path.join(pagesDir, "api"), { recursive: true });
      const pagePath = path.join(pagesDir, "index.tsx");
      const apiPath = path.join(pagesDir, "api", "hello.ts");
      fs.writeFileSync(pagePath, "export default function Page() { return null; }");
      fs.writeFileSync(apiPath, "export default function handler() {};");
      fs.writeFileSync(middlewarePath, "throw new Error('middleware-canary');");
      fs.writeFileSync(instrumentationPath, "export function register() {};");

      const code = await generatePagesResponseEntry(
        pagesDir,
        await resolveNextConfig({ generateBuildId: () => "split-build" }),
        createValidFileMatcher(),
        middlewarePath,
        instrumentationPath,
      );

      expect(code).toContain(JSON.stringify(toSlash(pagePath)));
      expect(code).toContain(JSON.stringify(toSlash(apiPath)));
      expect(code).toContain("createPagesPageHandler");
      expect(code).toContain("handlePagesApiRoute");
      expect(code).toContain("return _reportRequestError(");
      expect(code).not.toContain("void _reportRequestError(");
      expect(code).toContain("export const hasMiddleware = true");
      expect(code).toContain(
        `await __ensureInstrumentationRegistered(_instrumentation, ${JSON.stringify(instrumentationPath)})`,
      );
      expect(code).not.toContain("await _instrumentation.register()");
      expect(code).not.toContain(JSON.stringify(middlewarePath));
      expect(code).not.toContain("runGeneratedMiddleware");
      expect(code).not.toContain("export async function runMiddleware");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Ported from Next.js: test/e2e/app-dir/instrumentation-order/instrumentation-order.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/instrumentation-order/instrumentation-order.test.ts
  it("registers Node instrumentation before Pages Router user modules", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-instrumentation-order-"));
    const pagesDir = path.join(tmpDir, "pages");
    const instrumentationPath = path.join(tmpDir, "instrumentation.ts");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      const pagePath = path.join(pagesDir, "index.tsx");
      fs.writeFileSync(pagePath, "export default function Page() { return null; }");
      fs.writeFileSync(instrumentationPath, "export function register() {};");

      const code = await generateServerEntry(
        pagesDir,
        await resolveNextConfig({}),
        createValidFileMatcher(),
        null,
        instrumentationPath,
        [],
        { nodeOpenTelemetryLoader: true },
      );
      const loaderIndex = code.indexOf(
        '__registerOpenTelemetryLoader("@opentelemetry/instrumentation/hook.mjs"',
      );
      const registrationIndex = code.indexOf("await __ensureInstrumentationRegistered(");
      const userModuleIndex = code.indexOf(
        `page_0 = await import(${JSON.stringify(toSlash(pagePath))})`,
      );

      expect(loaderIndex).toBeGreaterThanOrEqual(0);
      expect(registrationIndex).toBeGreaterThan(loaderIndex);
      expect(userModuleIndex).toBeGreaterThan(registrationIndex);
      expect(code).toContain("async function __initializeApplication()");
      expect(code).toContain(
        "return __applicationInitialization ??= __shareIsolatePromise(__initializeApplication(), ctx)",
      );
      expect(code).not.toContain(
        `const page_0 = await import(${JSON.stringify(toSlash(pagePath))})`,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Next.js adds the static prefix of the route a dynamic interception path
  // intercepts to the client router filter:
  // packages/next/src/lib/create-client-router-filter.ts
  it("publishes the client router filter prefixes of dynamic interception routes", async () => {
    const fixturesDir = path.resolve(import.meta.dirname, "fixtures");
    const graph = await buildAppRouteGraph(
      path.join(fixturesDir, "app-basic", "app"),
      createValidFileMatcher(),
    );
    const prefixes = toClientRouterFilterInterceptPrefixes(graph.routes);
    // top/@modal/(..)film/[imdbId]
    expect(prefixes).toContain("/film");
    // admin/@modal/(...)photos/[id]
    expect(prefixes).toContain("/photos");
    // interception-dyn-single/@modal/(.)[a]/[b]
    expect(prefixes).toContain("/interception-dyn-single");
    // slow-intercept/@modal/(.)photo: a static interception path
    expect(prefixes).not.toContain("/slow-intercept/photo");

    const pagesDir = path.join(fixturesDir, "pages-basic", "pages");
    const withIntercepts = await generateClientEntry(
      pagesDir,
      await resolveNextConfig({}),
      createValidFileMatcher(),
      { clientRouterFilterIntercepts: ["/film"] },
    );
    expect(withIntercepts).toContain(
      'window.__VINEXT_CLIENT_ROUTER_FILTER_INTERCEPTS__ = ["/film"];',
    );
    const withoutIntercepts = await generateClientEntry(
      pagesDir,
      await resolveNextConfig({}),
      createValidFileMatcher(),
    );
    expect(withoutIntercepts).not.toContain("__VINEXT_CLIENT_ROUTER_FILTER_INTERCEPTS__");
  });

  it("leaves Pages API routes out of the client entry", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-api-client-entry-"));
    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(path.join(pagesDir, "api", "internal"), { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );
      fs.writeFileSync(
        path.join(pagesDir, "api", "internal", "operator-endpoint.ts"),
        "export default function handler() {}",
      );

      const clientCode = await generateClientEntry(
        pagesDir,
        await resolveNextConfig({}),
        createValidFileMatcher(),
      );

      expect(clientCode).toContain("window.__VINEXT_PAGES_LINK_PREFETCH_ROUTES__ = [");
      expect(clientCode).not.toContain("operator-endpoint");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Ported from Next.js: test/e2e/no-page-props/no-page-props.test.ts
  // https://github.com/vercel/next.js/blob/v16.3.0-canary.80/test/e2e/no-page-props/no-page-props.test.ts
  it("uses the framework error page in server and client entries when _error is absent", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-default-error-entry-"));
    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );

      const nextConfig = await resolveNextConfig({});
      const matcher = createValidFileMatcher();
      const serverCode = await generateServerEntry(pagesDir, nextConfig, matcher, null, null);
      const clientCode = await generateClientEntry(pagesDir, nextConfig, matcher);

      expect(serverCode).toContain('import * as ErrorPageModule from "next/error";');
      expect(clientCode).toContain('"/_error": () => import("next/error")');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Ported from Next.js: test/e2e/no-page-props/no-page-props.test.ts
  // https://github.com/vercel/next.js/blob/v16.3.0-canary.80/test/e2e/no-page-props/no-page-props.test.ts
  it("uses a custom error page in the client entry across configured page extensions", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-custom-error-entry-"));
    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );
      const errorFilePath = path.join(pagesDir, "_error.page.tsx");
      fs.writeFileSync(errorFilePath, "export default function ErrorPage() { return null; }");

      const nextConfig = await resolveNextConfig({ pageExtensions: ["page.tsx", "tsx"] });
      const clientCode = await generateClientEntry(
        pagesDir,
        nextConfig,
        createValidFileMatcher(nextConfig.pageExtensions),
      );

      expect(clientCode).toContain(
        `"/_error": () => import(${JSON.stringify(toSlash(errorFilePath))})`,
      );
      expect(clientCode).not.toContain('"/_error": () => import("next/error")');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Refs #1474: Pages Router client entry must import the user's
  // `instrumentation-client.ts` (at the project root) as a side-effect import
  // before calling `hydrateRoot()`. Mirrors Next.js's `page-bootstrap.ts`
  // which side-effect-imports `require-instrumentation-client` ahead of
  // `initialize` / `hydrate` (see
  // .nextjs-ref/packages/next/src/client/page-bootstrap.ts line 1).
  //
  // Ported from Next.js: test/e2e/instrumentation-client-hook/instrumentation-client-hook.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/instrumentation-client-hook/instrumentation-client-hook.test.ts
  it("imports the user's instrumentation-client.ts before calling hydrateRoot()", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-client-entry-"));
    const pagesDir = path.join(tmpDir, "pages");
    const instrumentationClientPath = path.join(tmpDir, "instrumentation-client.ts");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );
      fs.writeFileSync(
        instrumentationClientPath,
        "(window as any).__INSTRUMENTATION_CLIENT_EXECUTED_AT = performance.now();",
      );

      const code = await generateClientEntry(
        pagesDir,
        await resolveNextConfig({}),
        createValidFileMatcher(),
        { instrumentationClientPath },
      );

      // The user's `instrumentation-client.ts` must be imported as a
      // side-effect import (no `from`, no `as`) so its top-level statements
      // execute when the client entry module is evaluated.
      const userImportIndex = code.indexOf(
        `import ${JSON.stringify(toSlash(instrumentationClientPath))}`,
      );
      const reactBootstrapIndex = code.indexOf("react-instance-bootstrap");
      const hydrateRootIndex = code.indexOf("hydrateRoot(");

      expect(reactBootstrapIndex).toBeGreaterThanOrEqual(0);
      expect(userImportIndex).toBeGreaterThanOrEqual(0);
      expect(hydrateRootIndex).toBeGreaterThanOrEqual(0);
      expect(reactBootstrapIndex).toBeLessThan(userImportIndex);
      expect(userImportIndex).toBeLessThan(hydrateRootIndex);
      // The address bar is canonical before user instrumentation reads it.
      const canonicalLocationIndex = code.indexOf("canonical-location");
      expect(canonicalLocationIndex).toBeGreaterThan(reactBootstrapIndex);
      expect(canonicalLocationIndex).toBeLessThan(userImportIndex);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("registers the host React instance before Pages Router dev hydration", () => {
    const code = createPagesDevHydrationScript({
      appModuleSource: "/tmp/test/pages/_app.tsx",
      pageModuleSource: "/tmp/test/pages/index.tsx",
      reactStrictMode: false,
    });
    const reactBootstrapIndex = code.indexOf("react-instance-bootstrap");
    const instrumentationIndex = code.indexOf('import "vinext/instrumentation-client"');
    const pageImportIndex = code.indexOf('await import("/tmp/test/pages/index.tsx")');
    const hydrateRootIndex = code.indexOf("hydrateRoot(");

    expect(reactBootstrapIndex).toBeGreaterThanOrEqual(0);
    expect(instrumentationIndex).toBeGreaterThanOrEqual(0);
    expect(pageImportIndex).toBeGreaterThanOrEqual(0);
    expect(hydrateRootIndex).toBeGreaterThanOrEqual(0);
    expect(reactBootstrapIndex).toBeLessThan(instrumentationIndex);
    expect(reactBootstrapIndex).toBeLessThan(pageImportIndex);
    expect(reactBootstrapIndex).toBeLessThan(hydrateRootIndex);

    const preloadReadyIndex = code.indexOf(
      "await window.__NEXT_PRELOADREADY?.(nextData.dynamicIds);",
    );
    expect(preloadReadyIndex).toBeGreaterThan(pageImportIndex);
    expect(preloadReadyIndex).toBeLessThan(hydrateRootIndex);
    const canonicalLocationIndex = code.indexOf("canonical-location");
    expect(canonicalLocationIndex).toBeGreaterThan(reactBootstrapIndex);
    expect(canonicalLocationIndex).toBeLessThan(instrumentationIndex);
  });

  it("omits the user instrumentation-client import when no file is present", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-client-entry-empty-"));
    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );

      const code = await generateClientEntry(
        pagesDir,
        await resolveNextConfig({}),
        createValidFileMatcher(),
        { instrumentationClientPath: null },
      );

      // Sanity check: the entry still wires up hydration and the hooks alias.
      expect(code).toContain("hydrateRoot(");
      expect(code).toContain("vinext/instrumentation-client");
      // No spurious bare imports referring to a non-existent project file.
      expect(code).not.toMatch(/import "[^"]*instrumentation-client\.ts"/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Ported from Next.js: test/e2e/middleware-rewrites/test/index.test.ts
  // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/middleware-rewrites/test/index.test.ts
  it("emits only getStaticProps pages in the Pages SSG prefetch manifest", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-ssg-manifest-"));
    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "ssg.tsx"),
        "export function getStaticProps() { return { props: {} }; } export default function Page() { return null; }",
      );
      fs.writeFileSync(
        path.join(pagesDir, "dynamic.tsx"),
        "export function getServerSideProps() { return { props: {} }; } export default function Page() { return null; }",
      );
      fs.writeFileSync(
        path.join(pagesDir, "public-alias.tsx"),
        "const loader = () => ({ props: {} }); export { loader as getStaticProps }; export default function Page() { return null; }",
      );
      fs.writeFileSync(
        path.join(pagesDir, "local-alias.tsx"),
        "const getStaticProps = () => ({ props: {} }); export { getStaticProps as loader }; export default function Page() { return null; }",
      );

      const code = await generateClientEntry(
        pagesDir,
        await resolveNextConfig({}),
        createValidFileMatcher(),
      );

      expect(code).toContain('window.__VINEXT_PAGES_SSG_PATTERNS__ = ["/local-alias","/ssg"]');
      expect(code).toContain('window.__VINEXT_PAGES_SSP_PATTERNS__ = ["/dynamic"]');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("embeds the Pages middleware matcher in the client entry", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-client-mw-matcher-"));
    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );

      const code = await generateClientEntry(
        pagesDir,
        await resolveNextConfig({}),
        createValidFileMatcher(),
        { middlewareMatcher: ["/ssr", { source: "/api/:path*" }] },
      );

      const prefix = "window.__VINEXT_MIDDLEWARE_MATCHER__ = ";
      const assignment = code.split("\n").find((line) => line.startsWith(prefix));
      expect(assignment).toBeDefined();
      expect(JSON.parse(assignment!.slice(prefix.length, -1))).toEqual([
        expect.objectContaining({ source: "/ssr", regexp: expect.any(String), flags: "" }),
        expect.objectContaining({
          source: "/api/:path*",
          regexp: expect.any(String),
          flags: "",
        }),
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("omits the React preamble when the React plugin is disabled", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-client-entry-preamble-"));
    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );

      const code = await generateClientEntry(
        pagesDir,
        await resolveNextConfig({}),
        createValidFileMatcher(),
        { reactPreamble: false },
      );

      expect(code).not.toContain("@vitejs/plugin-react/preamble");
      expect(code).toContain("hydrateRoot(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("hydrates _app with the full Pages props envelope", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-client-entry-props-"));
    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "_app.tsx"),
        "export default function App({ Component, pageProps }) { return <Component {...pageProps} />; }",
      );
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );

      const code = await generateClientEntry(
        pagesDir,
        await resolveNextConfig({}),
        createValidFileMatcher(),
      );

      expect(code).toContain(
        'const props = nextData.props && typeof nextData.props === "object" ? nextData.props : {};',
      );
      expect(code).toContain("const rawPageProps = props.pageProps;");
      expect(code).toContain(
        'const pageProps = rawPageProps && typeof rawPageProps === "object" ? rawPageProps : {};',
      );
      // next/router is the public facade: the entry's hooks ride on its
      // default, the module instance the app's own next/router imports share.
      expect(code).toContain('import Router from "next/router";');
      expect(code).toContain("wrapWithRouterContext,");
      expect(code).toContain("_initializePagesRouterReadyFromNextData,");
      expect(code).toContain('} = Router[Symbol.for("vinext.pagesClientEntryHooks")];');
      expect(code).toContain("_initializePagesRouterReadyFromNextData(nextData);");
      expect(code).toContain("router: Router,");
      expect(code).not.toContain("pageProps: rawPageProps,");
      expect(code).toContain("element = wrapWithRouterContext(element, resolveHydrationCommit);");
      // Like Next.js's client/index.tsx, preload the server-rendered dynamic()
      // modules before hydrating.
      const preloadReadyIndex = code.indexOf(
        "await window.__NEXT_PRELOADREADY?.(nextData.dynamicIds);",
      );
      // After _app loads, so its module-scope dynamic() calls are registered.
      expect(code).toContain("await appLoader()");
      expect(preloadReadyIndex).toBeGreaterThan(code.indexOf("await appLoader()"));
      expect(preloadReadyIndex).toBeLessThan(code.indexOf("hydrateRoot("));
      // _app loads before the page, as in Next.js's hydrate()
      // (client/index.tsx:836), so _app's CSS is inserted first.
      expect(code.indexOf("await appLoader()")).toBeLessThan(
        code.indexOf("const pageModule = await loader()"),
      );
      expect(code).toContain("await hydrationCommitted;");
      expect(code).toContain("const shouldHydrateQuery =");
      expect(code).toContain("const initialMatchesMiddleware =");
      expect(code).toContain("nextData.__vinext?.hasMiddleware === true");
      expect(code).toContain("nextData.__vinext?.hasRewrites === true");
      expect(code).toContain(
        "const routeUrl = nextData.isFallback ? nextData.__vinext?.routeUrl : undefined;",
      );
      expect(code).toContain("await Router.replace(");
      expect(code).toContain("routeUrl || currentUrl,");
      expect(code).toContain("routeUrl ? currentUrl : undefined,");
      expect(code).toContain(
        "{ _h: 1, scroll: false, shallow: !nextData.isFallback && !initialMatchesMiddleware },",
      );
      expect(code).not.toContain("function VinextHydrationMarker");
      expect(code).not.toContain("React.createElement(VinextHydrationMarker");
      expect(code).toContain("hydrateRoot(container, element, hydrateRootOptions)");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("gracefully skips Pages Router initialization without __NEXT_DATA__", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-client-entry-no-data-"));
    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );

      const code = await generateClientEntry(
        pagesDir,
        await resolveNextConfig({}),
        createValidFileMatcher(),
      );
      const initializationStart = code.indexOf(
        'const nextDataElement = document.getElementById("__NEXT_DATA__");',
      );
      const initializationEnd = code.indexOf("  let hydrateRootOptions;", initializationStart);
      const initializationCode = code.slice(initializationStart, initializationEnd);
      const errors: string[] = [];
      await expect(
        vm.runInNewContext(`(async () => {${initializationCode}\n}\nawait hydrate();})()`, {
          window: {},
          document: { getElementById: () => null },
          console: { error: (message: string) => errors.push(message) },
          _initializePagesRouterReadyFromNextData: () => {
            throw new Error("router readiness must not initialize without __NEXT_DATA__");
          },
        }),
      ).resolves.toBeUndefined();
      expect(errors).toEqual(["[vinext] No __NEXT_DATA__ found"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("installs the dev error overlay before loading Pages Router modules", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-client-entry-overlay-"));
    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );

      const code = await generateClientEntry(
        pagesDir,
        await resolveNextConfig({}),
        createValidFileMatcher(),
      );

      const overlayImportIndex = code.indexOf('await import("vinext/dev-error-overlay")');
      const pageLoadIndex = code.indexOf("const pageModule = await loader()");
      const hydrateRootIndex = code.indexOf("hydrateRoot(container, element, hydrateRootOptions)");

      expect(overlayImportIndex).toBeGreaterThanOrEqual(0);
      expect(pageLoadIndex).toBeGreaterThanOrEqual(0);
      expect(hydrateRootIndex).toBeGreaterThanOrEqual(0);
      expect(code).toContain("overlay.installDevErrorOverlay()");
      expect(code).toContain("overlay.installViteHmrErrorHandler(import.meta.hot)");
      expect(code).toContain("overlay.reportInitialDevServerErrors()");
      expect(code).toContain("onCaughtError: overlay.devOnCaughtError");
      expect(code).toContain("onUncaughtError: overlay.devOnUncaughtError");
      expect(overlayImportIndex).toBeLessThan(pageLoadIndex);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Ported from Next.js: `reactStrictMode` wraps the client tree in
  // <React.StrictMode> via the `process.env.__NEXT_STRICT_MODE` branch in
  // .nextjs-ref/packages/next/src/client/index.tsx (around line 787). vinext
  // signals this to its router shim via `window.__VINEXT_REACT_STRICT_MODE__`,
  // which `wrapWithRouterContext` reads so the wrap is applied on the initial
  // hydration AND every navigation render (Next.js's `doRender` closure runs
  // for both). For the Pages Router the default is OFF —
  // `reactStrictMode === null ? false` in
  // .nextjs-ref/packages/next/src/build/define-env.ts — so the flag is `true`
  // only when the option is explicitly `true`.
  it("publishes the reactStrictMode flag to the client entry when reactStrictMode is true", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-client-entry-strict-"));
    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );

      const code = await generateClientEntry(
        pagesDir,
        await resolveNextConfig({ reactStrictMode: true }),
        createValidFileMatcher(),
      );

      // The flag is set before hydrate() runs so wrapWithRouterContext sees it
      // on the very first render.
      const flagIndex = code.indexOf("window.__VINEXT_REACT_STRICT_MODE__ = true;");
      const hydrateRootIndex = code.indexOf("hydrateRoot(container, element, hydrateRootOptions)");

      expect(flagIndex).toBeGreaterThanOrEqual(0);
      expect(hydrateRootIndex).toBeGreaterThanOrEqual(0);
      expect(flagIndex).toBeLessThan(hydrateRootIndex);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("publishes a false reactStrictMode flag for the Pages Router by default or when disabled", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-client-entry-no-strict-"));
    const pagesDir = path.join(tmpDir, "pages");

    try {
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );

      // Unset → Pages Router default is OFF (Next.js: `reactStrictMode === null ? false`).
      const defaultCode = await generateClientEntry(
        pagesDir,
        await resolveNextConfig({}),
        createValidFileMatcher(),
      );
      expect(defaultCode).toContain("window.__VINEXT_REACT_STRICT_MODE__ = false;");
      expect(defaultCode).not.toContain("window.__VINEXT_REACT_STRICT_MODE__ = true;");

      // Explicit false → also OFF.
      const disabledCode = await generateClientEntry(
        pagesDir,
        await resolveNextConfig({ reactStrictMode: false }),
        createValidFileMatcher(),
      );
      expect(disabledCode).toContain("window.__VINEXT_REACT_STRICT_MODE__ = false;");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
