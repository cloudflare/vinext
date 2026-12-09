/**
 * Build report tests — verifies route classification, formatting, and sorting.
 *
 * Tests the static export detection helpers and the classification
 * logic for both Pages Router and App Router routes, using real fixture files
 * where integration testing is needed.
 */
import { describe, it, expect, afterAll, afterEach, vi } from "vite-plus/test";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import {
  hasExportedName,
  hasNamedExport,
  extractExportConstString,
  extractExportConstBoolean,
  extractExportConstNumber,
  extractGetStaticPropsRevalidate,
  classifyPagesRoute,
  classifyAppRoute,
  classifyAppRouteHandler,
  classifyAppRouteWithSegments,
  buildReportRows,
  detectRequestTimeApiUsage,
  formatBuildReport,
  printBuildReport,
  definesOwnGetInitialProps,
  type ReportPageInfo,
  type RouteRow,
} from "../packages/vinext/src/build/report.js";
import { appRouter, invalidateAppRouteCache } from "../packages/vinext/src/routing/app-router.js";
import { invalidateRouteCache } from "../packages/vinext/src/routing/pages-router.js";

// The report colors its output as Next.js does, deciding when its color module
// loads, so the exact-output tests below load it with colors off. The color
// tests load it again with their own environment.
const previousNoColor = vi.hoisted(() => {
  const previous = process.env.NO_COLOR;
  process.env.NO_COLOR = "1";
  return previous;
});
afterAll(() => {
  if (previousNoColor === undefined) delete process.env.NO_COLOR;
  else process.env.NO_COLOR = previousNoColor;
});

const FIXTURES_PAGES = path.resolve("tests/fixtures/pages-basic/pages");
const FIXTURES_APP = path.resolve("tests/fixtures/app-basic/app");

// ─── hasNamedExport ───────────────────────────────────────────────────────────

describe("hasNamedExport", () => {
  it("detects async function declaration", () => {
    expect(hasNamedExport("export async function getStaticProps() {}", "getStaticProps")).toBe(
      true,
    );
  });

  it("detects sync function declaration", () => {
    expect(hasNamedExport("export function getServerSideProps() {}", "getServerSideProps")).toBe(
      true,
    );
  });

  it("detects const variable declaration", () => {
    expect(hasNamedExport("export const revalidate = 60;", "revalidate")).toBe(true);
  });

  it("detects let variable declaration", () => {
    expect(hasNamedExport("export let dynamic = 'auto';", "dynamic")).toBe(true);
  });

  it("detects re-export specifier", () => {
    expect(hasNamedExport("export { getStaticProps, foo };", "getStaticProps")).toBe(true);
  });

  it("detects re-export with alias", () => {
    expect(hasNamedExport("export { getStaticProps as gsp };", "getStaticProps")).toBe(true);
  });

  it("does not detect alias exported under the searched name", () => {
    expect(hasNamedExport("export { gsp as getStaticProps };", "getStaticProps")).toBe(false);
  });

  it("matches Next.js local-name handling for aliased exports", () => {
    expect(hasExportedName("export { gsp as getStaticProps };", "getStaticProps")).toBe(false);
    expect(hasExportedName("export { getStaticProps as gsp };", "getStaticProps")).toBe(true);
  });

  it("ignores type-only exports with a runtime data-fetching name", () => {
    expect(
      hasExportedName('export type { Loader as getStaticProps } from "./data";', "getStaticProps"),
    ).toBe(false);
    expect(
      hasExportedName(
        "type Loader = () => unknown; export { type Loader as getStaticProps };",
        "getStaticProps",
      ),
    ).toBe(false);
  });

  it("returns false when export is absent", () => {
    expect(hasNamedExport("export default function Page() {}", "getStaticProps")).toBe(false);
  });

  it("does not match partial names (false positive guard)", () => {
    // 'getStaticPropsExtra' should not match 'getStaticProps'
    expect(hasNamedExport("export function getStaticPropsExtra() {}", "getStaticProps")).toBe(
      false,
    );
  });

  it("detects export on a line following other code", () => {
    const code = `const x = 1;\nexport async function getStaticProps() {}`;
    expect(hasNamedExport(code, "getStaticProps")).toBe(true);
  });

  it("detects TypeScript-annotated const", () => {
    expect(hasNamedExport("export const dynamic: string = 'force-dynamic';", "dynamic")).toBe(true);
  });

  it("ignores export-shaped text inside block comments", () => {
    const code = `/*
export function getServerSideProps() {}
*/`;
    expect(hasNamedExport(code, "getServerSideProps")).toBe(false);
  });
});

// ─── extractExportConstString ─────────────────────────────────────────────────

describe("extractExportConstString", () => {
  it("extracts plain string value", () => {
    expect(extractExportConstString("export const dynamic = 'force-dynamic';", "dynamic")).toBe(
      "force-dynamic",
    );
  });

  it("extracts double-quoted string value", () => {
    expect(extractExportConstString('export const dynamic = "force-static";', "dynamic")).toBe(
      "force-static",
    );
  });

  it("extracts value with TypeScript type annotation", () => {
    expect(extractExportConstString("export const dynamic: string = 'error';", "dynamic")).toBe(
      "error",
    );
  });

  it("extracts no-substitution template literal values", () => {
    expect(extractExportConstString("export const dynamic = `force-dynamic`;", "dynamic")).toBe(
      "force-dynamic",
    );
  });

  it("ignores export-shaped string values inside block comments", () => {
    const code = `/*
export const dynamic = "force-dynamic";
*/`;
    expect(extractExportConstString(code, "dynamic")).toBeNull();
  });

  it("returns null when export is absent", () => {
    expect(extractExportConstString("export const revalidate = 60;", "dynamic")).toBeNull();
  });

  it("returns null for non-string value", () => {
    expect(extractExportConstString("export const revalidate = 60;", "revalidate")).toBeNull();
  });
});

// ─── extractExportConstBoolean ────────────────────────────────────────────────

describe("extractExportConstBoolean", () => {
  it("extracts true and false, through a TypeScript annotation", () => {
    expect(extractExportConstBoolean("export const dynamicParams = false;", "dynamicParams")).toBe(
      false,
    );
    expect(
      extractExportConstBoolean("export const dynamicParams: boolean = true;", "dynamicParams"),
    ).toBe(true);
  });

  it("returns null for a missing or non-boolean export", () => {
    expect(extractExportConstBoolean("export const revalidate = 60;", "dynamicParams")).toBeNull();
    expect(
      extractExportConstBoolean('export const dynamicParams = "false";', "dynamicParams"),
    ).toBeNull();
  });
});

// ─── extractExportConstNumber ─────────────────────────────────────────────────

describe("extractExportConstNumber", () => {
  it("extracts integer", () => {
    expect(extractExportConstNumber("export const revalidate = 60;", "revalidate")).toBe(60);
  });

  it("extracts zero", () => {
    expect(extractExportConstNumber("export const revalidate = 0;", "revalidate")).toBe(0);
  });

  it("extracts Infinity", () => {
    expect(extractExportConstNumber("export const revalidate = Infinity;", "revalidate")).toBe(
      Infinity,
    );
  });

  it("extracts false as Infinity (revalidate = false means cache indefinitely)", () => {
    expect(extractExportConstNumber("export const revalidate = false;", "revalidate")).toBe(
      Infinity,
    );
  });

  it("extracts negative value", () => {
    expect(extractExportConstNumber("export const revalidate = -1;", "revalidate")).toBe(-1);
  });

  it("extracts with TypeScript type annotation", () => {
    expect(extractExportConstNumber("export const revalidate: number = 120;", "revalidate")).toBe(
      120,
    );
  });

  it("extracts numeric separators", () => {
    expect(extractExportConstNumber("export const revalidate = 60_000;", "revalidate")).toBe(60000);
  });

  it("extracts config from TypeScript files with generic arrow syntax", () => {
    const code = `const identity = <T>(value: T) => value;
export const revalidate = 60;`;
    expect(extractExportConstNumber(code, "revalidate")).toBe(60);
  });

  it("returns null when export is absent", () => {
    expect(extractExportConstNumber("export const dynamic = 'auto';", "revalidate")).toBeNull();
  });
});

// ─── extractGetStaticPropsRevalidate ──────────────────────────────────────────

describe("extractGetStaticPropsRevalidate", () => {
  it("extracts positive integer revalidate", () => {
    const code = `export async function getStaticProps() {
  return { props: {}, revalidate: 60 };
}`;
    expect(extractGetStaticPropsRevalidate(code)).toBe(60);
  });

  // These bare return-object cases intentionally exercise the whole-file
  // fallback path used when no local getStaticProps declaration is present.
  it("extracts revalidate: 0 (treat as SSR)", () => {
    const code = `return { props: {}, revalidate: 0 };`;
    expect(extractGetStaticPropsRevalidate(code)).toBe(0);
  });

  it("extracts revalidate: false (fully static)", () => {
    const code = `return { props: {}, revalidate: false };`;
    expect(extractGetStaticPropsRevalidate(code)).toBe(false);
  });

  it("extracts revalidate: Infinity (fully static)", () => {
    const code = `return { props: {}, revalidate: Infinity };`;
    expect(extractGetStaticPropsRevalidate(code)).toBe(Infinity);
  });

  it("returns null when revalidate key is absent", () => {
    const code = `export async function getStaticProps() {
  return { props: { foo: 1 } };
}`;
    expect(extractGetStaticPropsRevalidate(code)).toBeNull();
  });

  it("ignores unrelated revalidate values outside getStaticProps", () => {
    const code = `const defaults = { revalidate: 30 };

export async function getStaticProps() {
  return { props: { ok: true } };
}`;
    expect(extractGetStaticPropsRevalidate(code)).toBeNull();
  });

  it("prefers revalidate inside getStaticProps over unrelated values elsewhere", () => {
    const code = `const defaults = { revalidate: 30 };

export async function getStaticProps() {
  return { props: {}, revalidate: 60 };
}`;
    expect(extractGetStaticPropsRevalidate(code)).toBe(60);
  });

  it("finds revalidate in a later return when an earlier return redirects", () => {
    const code = `export async function getStaticProps(ctx) {
  if (!ctx.params?.slug) {
    return { redirect: { destination: "/", permanent: false } };
  }
  return { props: { data: 1 }, revalidate: 60 };
}`;
    expect(extractGetStaticPropsRevalidate(code)).toBe(60);
  });

  it("ignores revalidate in a function defined after getStaticProps", () => {
    const code = `export function getStaticProps() {
  return { props: {} };
}

export function unrelated() {
  return { revalidate: 999 };
}`;
    expect(extractGetStaticPropsRevalidate(code)).toBeNull();
  });

  it("extracts revalidate from a function declaration with destructured params", () => {
    const code = `export async function getStaticProps({ params }) {
  return { props: { slug: params?.slug ?? null }, revalidate: 60 };
}`;
    expect(extractGetStaticPropsRevalidate(code)).toBe(60);
  });

  it("extracts revalidate from a function expression with destructured params", () => {
    const code = `export const getStaticProps = async function({ params }) {
  return { props: { slug: params?.slug ?? null }, revalidate: 60 };
}`;
    expect(extractGetStaticPropsRevalidate(code)).toBe(60);
  });

  it("ignores revalidate in a nested helper function inside getStaticProps", () => {
    const code = `export function getStaticProps() {
  const helper = () => {
    return { revalidate: 999 };
  };

  return { props: {} };
}`;
    expect(extractGetStaticPropsRevalidate(code)).toBeNull();
  });

  it("ignores revalidate in a nested named function inside getStaticProps", () => {
    const code = `export function getStaticProps() {
  function helper(paramOne, paramTwo, paramThree, paramFour, paramFive) {
    return { revalidate: 999 };
  }

  return { props: {} };
}`;
    expect(extractGetStaticPropsRevalidate(code)).toBeNull();
  });

  it("ignores revalidate in a nested implicit-arrow helper inside block-body getStaticProps", () => {
    const code = `export const getStaticProps = async () => {
  const helper = () => ({ revalidate: 999 });

  return { props: {} };
}`;
    expect(extractGetStaticPropsRevalidate(code)).toBeNull();
  });

  it("ignores revalidate in a nested implicit-arrow helper inside function-expression getStaticProps", () => {
    const code = `export const getStaticProps = async function() {
  const helper = () => ({ revalidate: 999 });

  return { props: {} };
}`;
    expect(extractGetStaticPropsRevalidate(code)).toBeNull();
  });

  it("ignores revalidate nested inside props data", () => {
    const code = `export async function getStaticProps() {
  return {
    props: {
      config: {
        revalidate: 999,
      },
    },
  };
}`;
    expect(extractGetStaticPropsRevalidate(code)).toBeNull();
  });

  it("ignores revalidate in an object-method helper inside getStaticProps", () => {
    const code = `export function getStaticProps() {
  const helper = {
    build() {
      return { revalidate: 999 };
    },
  };

  return { props: {} };
}`;
    expect(extractGetStaticPropsRevalidate(code)).toBeNull();
  });

  it("ignores revalidate in object-method helpers named get and async", () => {
    const code = `export function getStaticProps() {
  const helper = {
    get() {
      return { revalidate: 999 };
    },
    async() {
      return { revalidate: 998 };
    },
  };

  return { props: {} };
}`;
    expect(extractGetStaticPropsRevalidate(code)).toBeNull();
  });

  it("ignores unrelated revalidate when getStaticProps is re-exported from another file", () => {
    const code = `const defaults = { revalidate: 30 };

export { getStaticProps } from "./shared";
`;
    expect(extractGetStaticPropsRevalidate(code)).toBeNull();
  });

  it("ignores an alias exported under the getStaticProps name", () => {
    const code = `const gsp = async () => ({ props: {}, revalidate: 60 });

export { gsp as getStaticProps };
`;
    expect(extractGetStaticPropsRevalidate(code)).toBeNull();
  });

  it("handles inline comment after value (fixture file style)", () => {
    // From tests/fixtures/pages-basic/pages/isr-test.tsx:
    //   revalidate: 1, // Revalidate every 1 second
    const code = `return { props: {}, revalidate: 1, // comment\n};`;
    expect(extractGetStaticPropsRevalidate(code)).toBe(1);
  });

  it("extracts revalidate from numeric separators in getStaticProps", () => {
    const code = `export async function getStaticProps() {
  return { props: {}, revalidate: 60_000 };
}`;
    expect(extractGetStaticPropsRevalidate(code)).toBe(60000);
  });
});

// ─── classifyPagesRoute (integration — real fixture files) ────────────────────

describe("classifyPagesRoute", () => {
  it("classifies isr-test.tsx as isr with revalidate=1", () => {
    const filePath = path.join(FIXTURES_PAGES, "isr-test.tsx");
    expect(classifyPagesRoute(filePath)).toEqual({
      hasStaticProps: true,
      type: "isr",
      revalidate: 1,
    });
  });

  it("classifies ssr.tsx as ssr", () => {
    const filePath = path.join(FIXTURES_PAGES, "ssr.tsx");
    expect(classifyPagesRoute(filePath)).toEqual({ hasServerSideProps: true, type: "ssr" });
  });

  it("classifies index.tsx as static", () => {
    const filePath = path.join(FIXTURES_PAGES, "index.tsx");
    expect(classifyPagesRoute(filePath)).toEqual({ type: "static" });
  });

  it("classifies api routes by path segment", () => {
    // Path contains /pages/api/ → always api
    const filePath = path.join(FIXTURES_PAGES, "api", "hello.ts");
    expect(classifyPagesRoute(filePath)).toEqual({ type: "api" });
  });

  it("returns unknown on file read failure (consistent with classifyAppRoute)", () => {
    expect(classifyPagesRoute("/nonexistent/pages/page.tsx")).toEqual({ type: "unknown" });
  });
});

// ─── classifyAppRoute ─────────────────────────────────────────────────────────

describe("classifyAppRoute", () => {
  it("classifies route handler (routePath only) as api", () => {
    const routePath = path.join(FIXTURES_APP, "api", "route.ts");
    expect(classifyAppRoute(null, routePath, false)).toEqual({ type: "api" });
  });

  it("classifies force-dynamic page as ssr", () => {
    const pagePath = path.join(FIXTURES_APP, "dynamic-test", "page.tsx");
    expect(classifyAppRoute(pagePath, null, false)).toEqual({ type: "ssr" });
  });

  it("classifies force-static page as static", () => {
    const pagePath = path.join(FIXTURES_APP, "static-test", "page.tsx");
    expect(classifyAppRoute(pagePath, null, true)).toEqual({ type: "static" });
  });

  it("classifies dynamic=error page as static (enforces static, not dynamic)", () => {
    // dynamic="error" means "throw if dynamic APIs are used" — the page is
    // statically rendered, same as force-static for classification purposes.
    const pagePath = path.join(FIXTURES_APP, "error-static-test", "page.tsx");
    expect(classifyAppRoute(pagePath, null, false)).toEqual({ type: "static" });
  });

  it("classifies revalidate=60 page as isr", () => {
    const pagePath = path.join(FIXTURES_APP, "revalidate-test", "page.tsx");
    expect(classifyAppRoute(pagePath, null, false)).toEqual({
      type: "isr",
      revalidate: 60,
    });
  });

  it("classifies revalidate=0 page as ssr", () => {
    const pagePath = path.join(FIXTURES_APP, "revalidate-zero-test", "page.tsx");
    expect(classifyAppRoute(pagePath, null, false)).toEqual({ type: "ssr" });
  });

  it("classifies page with isDynamic=true and no config as ssr", () => {
    // blog/[slug]/page.tsx has no dynamic or revalidate exports, and the route
    // is dynamic (isDynamic=true). Without explicit config, falls back to ssr.
    const pagePath = path.join(FIXTURES_APP, "blog", "[slug]", "page.tsx");
    expect(classifyAppRoute(pagePath, null, true)).toEqual({ type: "ssr" });
  });

  it("classifies page with isDynamic=false and no config as unknown", () => {
    // No explicit config, no dynamic segments — cannot confirm static without
    // actually running the build. Reported as unknown.
    expect(classifyAppRoute("/nonexistent/page.tsx", null, false)).toEqual({
      type: "unknown",
    });
  });

  it("classifies revalidate=false page as static", () => {
    // revalidate = false means "cache indefinitely".
    const pagePath = path.join(FIXTURES_APP, "revalidate-false-test", "page.tsx");
    expect(classifyAppRoute(pagePath, null, false)).toEqual({ type: "static" });
  });

  // Next.js reads every segment's config on the page's path, not the page's
  // alone: a `force-dynamic` segment anywhere bails static generation out when
  // it renders (server/app-render/create-component-tree.tsx:317-336, v16.4.6),
  // the nested-most `dynamic` wins otherwise (build/utils.ts reduceAppConfig),
  // the shortest `revalidate` applies, and a `revalidate = 0` segment bails out
  // unless a segment at or above it set `force-static`
  // (create-component-tree.tsx:347-378). Next.js's test/e2e/app-dir/hooks sets
  // `force-dynamic` on its root layout alone.
  describe("with the config of the page's layouts", () => {
    let root: string;
    afterEach(async () => {
      if (root) await fs.rm(root, { recursive: true, force: true });
    });

    async function classify(
      layouts: string[],
      page: string,
      parallel: string[] = [],
    ): Promise<ReturnType<typeof classifyAppRoute>> {
      root = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-app-segment-config-"));
      const write = async (name: string, source: string) => {
        const filePath = path.join(root, name);
        await fs.writeFile(filePath, `${source}\nexport default function C() { return null; }\n`);
        return filePath;
      };
      const layoutPaths = await Promise.all(
        layouts.map((source, index) => write(`layout-${index}.tsx`, source)),
      );
      const parallelPaths = await Promise.all(
        parallel.map((source, index) => write(`slot-${index}.tsx`, source)),
      );
      const pagePath = await write("page.tsx", page);
      return classifyAppRoute(pagePath, null, false, layoutPaths, parallelPaths);
    }

    it("classifies a page under a force-dynamic root layout as ssr", async () => {
      await expect(classify(['export const dynamic = "force-dynamic";'], "")).resolves.toEqual({
        type: "ssr",
      });
    });

    it("keeps a layout's force-dynamic over a nested page's force-static", async () => {
      await expect(
        classify(
          ['export const dynamic = "force-dynamic";'],
          'export const dynamic = "force-static";',
        ),
      ).resolves.toEqual({ type: "ssr" });
    });

    it("lets a nested page's force-static win over a layout's error", async () => {
      await expect(
        classify(
          ['export const dynamic = "error";', "export const revalidate = 60;"],
          'export const dynamic = "force-static";',
        ),
      ).resolves.toEqual({ type: "static" });
    });

    it("takes the shortest revalidate of the path", async () => {
      await expect(
        classify(["export const revalidate = 30;"], "export const revalidate = 60;"),
      ).resolves.toEqual({ type: "isr", revalidate: 30 });
    });

    it("classifies a layout's revalidate = 0 as ssr unless force-static is set above it", async () => {
      await expect(
        classify(["export const revalidate = 0;"], 'export const dynamic = "force-static";'),
      ).resolves.toEqual({ type: "ssr" });
      await expect(
        classify(['export const dynamic = "force-static";'], "export const revalidate = 0;"),
      ).resolves.toEqual({ type: "static" });
    });

    it("classifies a page whose parallel slot is force-dynamic as ssr", async () => {
      await expect(
        classify([], "export const revalidate = 60;", ['export const dynamic = "force-dynamic";']),
      ).resolves.toEqual({ type: "ssr" });
    });

    it("reads a scanned route's layouts", async () => {
      const appDir = path.resolve("tests/fixtures/app-basic/app");
      const routes = await appRouter(appDir);
      const route = routes.find(
        (candidate) => candidate.pattern === "/layout-segment-config/force-dynamic",
      );
      expect(route).toBeDefined();
      expect(classifyAppRouteWithSegments(route!, route!.pagePath, false)).toEqual({
        type: "ssr",
      });
    });
  });
});

describe("classifyAppRouteHandler", () => {
  async function classifySource(code: string) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-route-handler-report-"));
    const filePath = path.join(root, "route.ts");
    try {
      await fs.writeFile(filePath, code);
      return classifyAppRouteHandler(filePath);
    } finally {
      await fs.rm(root, { force: true, recursive: true });
    }
  }

  it("matches Next.js static generation eligibility", () => {
    expect(
      classifyAppRouteHandler(path.join(FIXTURES_APP, "api", "static-data", "route.ts")),
    ).toEqual({ hasGet: true, staticGenerationEnabled: true });
    expect(classifyAppRouteHandler(path.join(FIXTURES_APP, "api", "no-cache", "route.ts"))).toEqual(
      { hasGet: true, staticGenerationEnabled: false },
    );
  });

  it("uses exported aliases for the Route Handler module contract", async () => {
    await expect(
      classifySource(`
        const handler = () => new Response("ok");
        const params = () => [];
        export { handler as GET, params as generateStaticParams };
      `),
    ).resolves.toEqual({ hasGet: true, staticGenerationEnabled: true });

    await expect(
      classifySource(`
        type Handler = () => Response;
        export type { Handler as GET };
        export const revalidate = 60;
      `),
    ).resolves.toEqual({ hasGet: false, staticGenerationEnabled: true });
  });

  it("rejects GET modules with methods Next.js cannot statically generate", async () => {
    // Ported from Next.js:
    // packages/next/src/server/route-modules/app-route/module.ts#hasNonStaticMethods
    await expect(
      classifySource(`
        export const revalidate = 60;
        export function GET() { return new Response("get"); }
        const mutate = () => new Response("post");
        export { mutate as POST };
      `),
    ).resolves.toEqual({ hasGet: true, staticGenerationEnabled: false });
  });

  it("fails closed for value-bearing export stars without walking the module graph", async () => {
    await expect(
      classifySource(`
        export const revalidate = 60;
        export function GET() { return new Response("get"); }
        export * from "./handlers";
      `),
    ).resolves.toEqual({ hasGet: true, staticGenerationEnabled: false });

    await expect(
      classifySource(`
        export const revalidate = 60;
        export function GET() { return new Response("get"); }
        export type * from "./types";
      `),
    ).resolves.toEqual({ hasGet: true, staticGenerationEnabled: true });
  });
});

// ─── buildReportRows ──────────────────────────────────────────────────────────

describe("buildReportRows", () => {
  it("returns empty array when no routes provided", () => {
    expect(buildReportRows({})).toEqual([]);
  });

  it("sorts routes by page path, as Next.js's filterAndSortList does", () => {
    const pageRoutes = [
      {
        pattern: "/ssr",
        patternParts: ["/ssr"],
        filePath: path.join(FIXTURES_PAGES, "ssr.tsx"),
        isDynamic: false,
        params: [],
      },
      {
        pattern: "/isr-test",
        patternParts: ["/isr-test"],
        filePath: path.join(FIXTURES_PAGES, "isr-test.tsx"),
        isDynamic: false,
        params: [],
      },
      {
        pattern: "/",
        patternParts: ["/"],
        filePath: path.join(FIXTURES_PAGES, "index.tsx"),
        isDynamic: false,
        params: [],
      },
    ];
    const apiRoutes = [
      {
        pattern: "/api/hello",
        patternParts: ["/api/hello"],
        filePath: path.join(FIXTURES_PAGES, "api", "hello.ts"),
        isDynamic: false,
        params: [],
      },
    ];
    const rows = buildReportRows({ pageRoutes, apiRoutes });
    expect(rows.map((row) => row.page)).toEqual(["/", "/api/hello", "/isr-test", "/ssr"]);
  });

  it("lists Next.js's built-in pages: /_not-found, a Pages-only /404 and a custom /_app", () => {
    const pageRoutes = [
      {
        pattern: "/",
        patternParts: ["/"],
        filePath: path.join(FIXTURES_PAGES, "index.tsx"),
        isDynamic: false,
        params: [],
      },
    ];
    expect(
      buildReportRows({ pageRoutes, hasCustomApp: true, listsPages404: true }).map(
        (row) => row.page,
      ),
    ).toEqual(["/", "/_app", "/404"]);
    expect(buildReportRows({ pageRoutes }).map((row) => row.page)).toEqual(["/"]);
    expect(buildReportRows({ appRoutes: [] }).map((row) => row.page)).toEqual(["/_not-found"]);
  });

  it("classifies a Pages page from its data fetching, as Next.js's build does", () => {
    const route = (name: string) => ({
      pattern: `/${name}`,
      patternParts: [`/${name}`],
      filePath: path.join(FIXTURES_PAGES, `${name}.tsx`),
      isDynamic: false,
      params: [],
    });
    const rows = buildReportRows({ pageRoutes: [route("isr-test"), route("ssr")] });
    // getStaticProps with `revalidate: 1`: SSG, expiring after expireTime.
    expect(rows[0].info).toMatchObject({
      isStatic: false,
      isSSG: true,
      initialCacheControl: { revalidate: 1, expire: 31536000 },
    });
    // getServerSideProps: on demand.
    expect(rows[1].info).toMatchObject({ isStatic: false, isSSG: false });
    expect(
      buildReportRows({ pageRoutes: [route("isr-test")], expireTime: 600 })[0].info
        .initialCacheControl,
    ).toEqual({ revalidate: 1, expire: 600 });
  });

  it("lists layout-only parallel-slot app routes as static, as Next.js does", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(FIXTURES_APP);
    const rows = buildReportRows({ appRoutes: routes });

    expect(rows.find((row) => row.page === "/parallel-nested/home")?.info.isStatic).toBe(true);
    expect(rows.find((row) => row.page === "/slot-collision")?.info.isStatic).toBe(true);
  });
});

// ─── formatBuildReport ────────────────────────────────────────────────────────

/** A row whose page info only sets what the test is about. */
function reportRow(page: string, info: Partial<ReportPageInfo> = {}): RouteRow {
  return {
    page,
    info: { isStatic: false, isSSG: false, isRoutePPREnabled: false, ssgPageRoutes: null, ...info },
  };
}

describe("formatBuildReport", () => {
  it("prints Next.js's tree, Revalidate and Expire columns and legend for a Pages build", () => {
    // packages/next/src/build/utils.ts printTreeView: the columns are
    // text-table aligned, Revalidate and Expire right-aligned, and the legend
    // names getStaticProps when there is no App Router.
    const out = formatBuildReport({
      pages: [
        reportRow("/", { isStatic: true }),
        reportRow("/api/hello"),
        reportRow("/isr-test", {
          isSSG: true,
          initialCacheControl: { revalidate: 1, expire: 31536000 },
        }),
        reportRow("/ssr"),
      ],
    });

    expect(out.split("\n")).toEqual([
      "Route (pages)   Revalidate  Expire",
      "┌ ○ /",
      "├ ƒ /api/hello",
      "├ ● /isr-test           1s      1y",
      "└ ƒ /ssr",
      "",
      "○  (Static)   prerendered as static content",
      "●  (SSG)      prerendered as static HTML (uses getStaticProps)",
      "ƒ  (Dynamic)  server-rendered on demand",
      "",
    ]);
    expect(out).not.toContain("(60s)");
    expect(out).not.toContain("?");
  });

  it("leaves out the Revalidate and Expire columns when no page has them", () => {
    const out = formatBuildReport({ app: [reportRow("/", { isStatic: true })] });
    expect(out.split("\n")[0]).toBe("Route (app)");
  });

  it("formats cache lifetimes as Next.js's humanReadableTimeRounded does", () => {
    const cellsOf = (revalidate: number, expire: number) =>
      formatBuildReport({
        pages: [reportRow("/a", { isSSG: true, initialCacheControl: { revalidate, expire } })],
      })
        .split("\n")[1]
        .split(/ {2,}/);
    expect(cellsOf(60, 31536000)).toEqual(["─ ● /a", "1m", "1y"]);
    expect(cellsOf(3600, 86400)).toEqual(["─ ● /a", "1h", "1d"]);
    // Weeks and days that aren't whole fall back to a smaller exact unit.
    expect(cellsOf(864000, 120)).toEqual(["─ ● /a", "10d", "2m"]);
    // Anything else rounds, marked with ≈.
    expect(cellsOf(100, 31536000)).toEqual(["─ ● /a", "≈2m", "1y"]);
  });

  it("uses ┌ for the first row, ├ for the middle ones, └ for the last, ─ alone", () => {
    const out = formatBuildReport({
      pages: [
        reportRow("/", { isStatic: true }),
        reportRow("/about", { isStatic: true }),
        reportRow("/contact", { isStatic: true }),
      ],
    });
    expect(out.split("\n").slice(1, 4)).toEqual(["┌ ○ /", "├ ○ /about", "└ ○ /contact"]);
    expect(formatBuildReport({ pages: [reportRow("/", { isStatic: true })] })).toContain("─ ○ /");
  });

  it("prints Next.js's symbols: edge and dynamic ƒ, ISR ○, and the Cache Components ones", () => {
    const symbolOf = (info: Partial<ReportPageInfo>) =>
      formatBuildReport({ app: [reportRow("/x", info)] })
        .split("\n")[1]
        .slice(2, 3);
    expect(symbolOf({})).toBe("ƒ");
    expect(symbolOf({ isStatic: true, isEdgeRuntime: true })).toBe("ƒ");
    expect(
      symbolOf({ isStatic: true, initialCacheControl: { revalidate: 60, expire: 31536000 } }),
    ).toBe("○");
    const ppr = { isRoutePPREnabled: true, isStatic: true, isSSG: true };
    expect(symbolOf({ ...ppr, hasPostponed: false })).toBe("○");
    expect(symbolOf({ ...ppr, hasPostponed: true })).toBe("◐");
    expect(symbolOf({ ...ppr, hasEmptyStaticShell: true })).toBe("ƒ");
    expect(symbolOf({ ...ppr, isDynamicAppRoute: true, hasPostponed: false })).toBe("ƒ");
  });

  it("prints a custom /_app without a symbol", () => {
    const out = formatBuildReport({
      pages: [reportRow("/", { isStatic: true }), reportRow("/_app", { isStatic: true })],
    });
    expect(out.split("\n")[2]).toBe("└   /_app");
  });

  it("prints the App Router tree before the Pages Router's, separated by a blank row", () => {
    const out = formatBuildReport({
      app: [reportRow("/", { isStatic: true }), reportRow("/_not-found", { isStatic: true })],
      pages: [reportRow("/legacy")],
    });
    expect(out.split("\n")).toEqual([
      "Route (app)",
      "┌ ○ /",
      "└ ○ /_not-found",
      "",
      "Route (pages)",
      "─ ƒ /legacy",
      "",
      "○  (Static)   prerendered as static content",
      "ƒ  (Dynamic)  server-rendered on demand",
      "",
    ]);
  });

  it("prints the Proxy (Middleware) row when the build has middleware", () => {
    const out = formatBuildReport(
      { pages: [reportRow("/", { isStatic: true })] },
      { hasMiddleware: true },
    );
    expect(out.split("\n")).toEqual([
      "Route (pages)",
      "─ ○ /",
      "",
      "ƒ Proxy (Middleware)",
      "",
      "○  (Static)  prerendered as static content",
      "",
    ]);
  });

  it("orders the legend as Next.js does: Static, SSG, Partial Prerender, Dynamic", () => {
    const out = formatBuildReport({
      app: [
        reportRow("/", { isStatic: true }),
        reportRow("/dash"),
        reportRow("/docs/[slug]", { isSSG: true }),
        reportRow("/shell/[id]", {
          isRoutePPREnabled: true,
          isStatic: true,
          isSSG: true,
          hasPostponed: true,
        }),
      ],
    });
    const legend = out.split("\n").filter((line) => /^[○●◐ƒ] {2}\(/.test(line));
    expect(legend).toEqual([
      "○  (Static)             prerendered as static content",
      "●  (SSG)                prerendered as static HTML (uses generateStaticParams)",
      "◐  (Partial Prerender)  prerendered as static HTML with dynamic server-streamed content",
      "ƒ  (Dynamic)            server-rendered on demand",
    ]);
  });

  it("prints a page with generated paths as their header, with a Next.js-style preview", () => {
    const ssg = (paths: string[]): Partial<ReportPageInfo> => ({
      isSSG: true,
      ssgPageRoutes: paths,
    });
    const out = formatBuildReport({
      app: [
        reportRow("/", { isStatic: true }),
        reportRow("/blog/[slug]", ssg(["/blog/a", "/blog/b", "/blog/c", "/blog/d", "/blog/e"])),
        reportRow("/docs/[slug]", ssg(["/a", "/b", "/c", "/d"])),
      ],
    });

    expect(out.split("\n")).toEqual([
      "Route (app)",
      "┌ ○ /",
      "├   /blog/[slug]",
      "│ ├ ● /blog/a",
      "│ ├ ● /blog/b",
      "│ ├ ● /blog/c",
      "│ └ ● [+2 more paths]",
      "└   /docs/[slug]",
      "  ├ ● /a",
      "  ├ ● /b",
      "  ├ ● /c",
      "  └ ● /d",
      "",
      "",
      "○  (Static)  prerendered as static content",
      "●  (SSG)     prerendered as static HTML (uses generateStaticParams)",
      "",
    ]);
  });

  it("prints a generated path with its own symbol and cache columns", () => {
    const row: RouteRow = {
      ...reportRow("/blog/[slug]", {
        isSSG: true,
        ssgPageRoutes: ["/blog/a", "/blog/b"],
        initialCacheControl: { revalidate: 60, expire: 31536000 },
      }),
      pathInfos: new Map([
        [
          "/blog/a",
          {
            isStatic: false,
            isSSG: true,
            isRoutePPREnabled: false,
            ssgPageRoutes: null,
            initialCacheControl: { revalidate: 60, expire: 31536000 },
          },
        ],
      ]),
    };
    expect(
      formatBuildReport({ app: [row] })
        .split("\n")
        .slice(0, 4),
    ).toEqual([
      "Route (app)       Revalidate  Expire",
      "─   /blog/[slug]          1m      1y",
      "  ├ ● /blog/a             1m      1y",
      // A path without info of its own takes the page's symbol, and no columns.
      "  └ ● /blog/b",
    ]);
  });

  it("prints an ƒ row before a page whose generated paths partly turned dynamic", () => {
    const out = formatBuildReport({
      app: [
        {
          ...reportRow("/blog/[slug]", { isSSG: true, ssgPageRoutes: ["/blog/a"] }),
          hasGSPAndRevalidateZero: true,
        },
      ],
    });
    expect(out.split("\n").slice(0, 4)).toEqual([
      "Route (app)",
      "─ ƒ /blog/[slug]",
      "─   /blog/[slug]",
      "  └ ● /blog/a",
    ]);
    expect(out).toContain("ƒ  (Dynamic)  server-rendered on demand");
  });
});

// ─── printBuildReport with pageExtensions ─────────────────────────────────────

describe("printBuildReport respects pageExtensions", () => {
  let tmpRoot: string;

  afterEach(async () => {
    if (tmpRoot) {
      // Invalidate both routers' caches — pages router tests set pagesDir at
      // tmpRoot/pages, so we invalidate that path too. This ensures a failing
      // test that skips its own finally-block cleanup doesn't pollute later tests.
      invalidateAppRouteCache();
      invalidateRouteCache(path.join(tmpRoot, "pages"));
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("app router: only reports routes matching configured pageExtensions", async () => {
    // Ported from Next.js MDX e2e pageExtensions behaviour:
    // test/e2e/app-dir/mdx/next.config.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/mdx/next.config.ts
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-report-app-"));
    const appDir = path.join(tmpRoot, "app");
    await fs.mkdir(path.join(appDir, "about"), { recursive: true });
    await fs.writeFile(
      path.join(appDir, "layout.tsx"),
      "export default function Layout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }",
    );
    await fs.writeFile(
      path.join(appDir, "page.tsx"),
      "export default function Page() { return <div>home</div>; }",
    );
    // This .mdx page should be excluded when mdx is not in pageExtensions
    await fs.writeFile(path.join(appDir, "about", "page.mdx"), "# About");

    // Capture stdout output from printBuildReport
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (msg: string) => lines.push(msg);
    try {
      invalidateAppRouteCache();
      await printBuildReport({ root: tmpRoot, pageExtensions: ["tsx", "ts", "jsx", "js"] });
    } finally {
      console.log = origLog;
    }

    const output = lines.join("\n");
    // / should appear (page.tsx matches)
    expect(output).toContain("/");
    // /about should NOT appear (page.mdx excluded — mdx not in pageExtensions)
    expect(output).not.toContain("/about");
  });

  it("app router: reports mdx routes when pageExtensions includes mdx", async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-report-app-mdx-"));
    const appDir = path.join(tmpRoot, "app");
    await fs.mkdir(path.join(appDir, "about"), { recursive: true });
    await fs.writeFile(
      path.join(appDir, "layout.tsx"),
      "export default function Layout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }",
    );
    await fs.writeFile(
      path.join(appDir, "page.tsx"),
      "export default function Page() { return <div>home</div>; }",
    );
    await fs.writeFile(path.join(appDir, "about", "page.mdx"), "# About");

    const lines: string[] = [];
    const origLog = console.log;
    console.log = (msg: string) => lines.push(msg);
    try {
      invalidateAppRouteCache();
      await printBuildReport({ root: tmpRoot, pageExtensions: ["tsx", "ts", "jsx", "js", "mdx"] });
    } finally {
      console.log = origLog;
    }

    const output = lines.join("\n");
    expect(output).toContain("/about");
  });

  it("pages router: only reports routes matching configured pageExtensions", async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-report-pages-"));
    const pagesDir = path.join(tmpRoot, "pages");
    await fs.mkdir(pagesDir, { recursive: true });
    await fs.writeFile(
      path.join(pagesDir, "index.tsx"),
      "export default function Page() { return <div>home</div>; }",
    );
    // This .mdx page should be excluded when mdx is not in pageExtensions
    await fs.writeFile(path.join(pagesDir, "about.mdx"), "# About");

    const lines: string[] = [];
    const origLog = console.log;
    console.log = (msg: string) => lines.push(msg);
    try {
      invalidateRouteCache(pagesDir);
      await printBuildReport({ root: tmpRoot, pageExtensions: ["tsx", "ts", "jsx", "js"] });
    } finally {
      console.log = origLog;
      invalidateRouteCache(pagesDir);
    }

    const output = lines.join("\n");
    expect(output).toContain("/");
    expect(output).not.toContain("/about");
  });

  it("pages router: reports mdx routes when pageExtensions includes mdx", async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-report-pages-mdx-"));
    const pagesDir = path.join(tmpRoot, "pages");
    await fs.mkdir(pagesDir, { recursive: true });
    await fs.writeFile(
      path.join(pagesDir, "index.tsx"),
      "export default function Page() { return <div>home</div>; }",
    );
    await fs.writeFile(path.join(pagesDir, "about.mdx"), "# About");

    const lines: string[] = [];
    const origLog = console.log;
    console.log = (msg: string) => lines.push(msg);
    try {
      invalidateRouteCache(pagesDir);
      await printBuildReport({
        root: tmpRoot,
        pageExtensions: ["tsx", "ts", "jsx", "js", "mdx"],
      });
    } finally {
      console.log = origLog;
      invalidateRouteCache(pagesDir);
    }

    const output = lines.join("\n");
    expect(output).toContain("/about");
  });
});

// ─── Prerender details in the report (cloudflare/vinext#565) ────────────────

describe("detectRequestTimeApiUsage", () => {
  let tmpRoot: string;

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  async function moduleUses(code: string): Promise<boolean> {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-report-request-api-"));
    const filePath = path.join(tmpRoot, "page.tsx");
    await fs.writeFile(filePath, code);
    return detectRequestTimeApiUsage(filePath);
  }

  it("sees request APIs imported from next/headers, next/server and next/cache", async () => {
    expect(await moduleUses(`import { cookies } from "next/headers";`)).toBe(true);
    expect(await moduleUses(`import { headers as h } from "next/headers";`)).toBe(true);
    expect(await moduleUses(`import { draftMode } from "next/headers";`)).toBe(true);
    expect(await moduleUses(`import { connection } from "next/server";`)).toBe(true);
    expect(await moduleUses(`import { unstable_noStore } from "next/cache";`)).toBe(true);
  });

  it("ignores type-only imports and unrelated exports of the same modules", async () => {
    expect(await moduleUses(`import type { cookies } from "next/headers";`)).toBe(false);
    expect(await moduleUses(`import { type cookies } from "next/headers";`)).toBe(false);
    expect(await moduleUses(`import { NextResponse } from "next/server";`)).toBe(false);
    expect(await moduleUses(`import { revalidatePath } from "next/cache";`)).toBe(false);
  });

  it("sees a default export that destructures searchParams", async () => {
    expect(
      await moduleUses(`export default async function Page({ searchParams }) { return null; }`),
    ).toBe(true);
    expect(
      await moduleUses(
        `const Page = ({ params, searchParams } = {}) => null;\nexport default Page;`,
      ),
    ).toBe(true);
    expect(
      await moduleUses(
        `function Page({ searchParams }) { return null; }\nexport { Page as default };`,
      ),
    ).toBe(true);
    expect(await moduleUses(`export default function Page({ params }) { return null; }`)).toBe(
      false,
    );
  });
});

describe("buildReportRows from the build's prerender results", () => {
  let tmpRoot: string;

  afterEach(async () => {
    invalidateAppRouteCache();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  async function appRoutesFor(files: Record<string, string>) {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-report-prerender-"));
    const appDir = path.join(tmpRoot, "app");
    for (const [file, code] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(appDir, file)), { recursive: true });
      await fs.writeFile(path.join(appDir, file), code);
    }
    invalidateAppRouteCache();
    return appRouter(appDir);
  }

  const rendered = (route: string, extra: object = {}) => ({
    route,
    status: "rendered" as const,
    outputFiles: [],
    revalidate: false as const,
    router: "app" as const,
    ...extra,
  });

  const ROOT_LAYOUT = "export default function Root({ children }) { return children; }";
  const BLOG_WITH_PARAMS =
    "export function generateStaticParams() { return []; }\nexport default function Post() { return null; }";

  it("prints the paths a dynamic route generated, with their Revalidate and Expire", async () => {
    const appRoutes = await appRoutesFor({
      "layout.tsx": ROOT_LAYOUT,
      "page.tsx": "export default function Home() { return null; }",
      "blog/[slug]/page.tsx": BLOG_WITH_PARAMS,
    });
    const isr = { revalidate: 60 };
    const rows = buildReportRows({
      appRoutes,
      prerenderResult: {
        routes: [
          rendered("/"),
          ...["a", "b", "c", "d", "e"].map((slug) =>
            rendered("/blog/:slug", { path: `/blog/${slug}`, ...isr }),
          ),
        ],
      },
    });

    expect(formatBuildReport({ app: rows }).split("\n")).toEqual([
      "Route (app)            Revalidate  Expire",
      "┌ ○ /",
      "├ ○ /_not-found",
      "└   /blog/[slug]               1m      1y",
      "  ├ ● /blog/a                  1m      1y",
      "  ├ ● /blog/b                  1m      1y",
      "  ├ ● /blog/c                  1m      1y",
      "  └ ● [+2 more paths]",
      "",
      "",
      "○  (Static)  prerendered as static content",
      "●  (SSG)     prerendered as static HTML (uses generateStaticParams)",
      "",
    ]);
  });

  it("prints a route whose generated paths partly turned dynamic as Next.js does", async () => {
    // packages/next/src/build/index.ts drops a generated path whose render
    // reached revalidate 0 from the page's list, and marks the page
    // hasGSPAndRevalidateZero while other paths stayed static.
    const appRoutes = await appRoutesFor({
      "layout.tsx": ROOT_LAYOUT,
      "blog/[slug]/page.tsx": BLOG_WITH_PARAMS,
    });
    const rows = buildReportRows({
      appRoutes,
      prerenderResult: {
        routes: [
          rendered("/blog/:slug", { path: "/blog/a" }),
          { route: "/blog/:slug", status: "skipped", reason: "dynamic", path: "/blog/b" },
        ],
      },
    });

    expect(formatBuildReport({ app: rows }).split("\n")).toEqual([
      "Route (app)",
      "┌ ○ /_not-found",
      "└ ƒ /blog/[slug]",
      "└   /blog/[slug]",
      "  └ ● /blog/a",
      "",
      "",
      "○  (Static)   prerendered as static content",
      "●  (SSG)      prerendered as static HTML (uses generateStaticParams)",
      "ƒ  (Dynamic)  server-rendered on demand",
      "",
    ]);

    // When every generated path turned dynamic, the page is dynamic.
    const allDynamic = buildReportRows({
      appRoutes,
      prerenderResult: {
        routes: [{ route: "/blog/:slug", status: "skipped", reason: "dynamic", path: "/blog/b" }],
      },
    });
    expect(formatBuildReport({ app: allDynamic })).toMatch(/^└ ƒ \/blog\/\[slug\]$/m);
  });

  it("reports a route whose Cache Components shell postponed as a partial prerender", async () => {
    // test/e2e/app-dir/cache-components-errors/module-scope.test.ts expects
    // "◐ /[dyn]" for a dynamic route without generateStaticParams, whose
    // fallback shell postpones, and "○" for the static pages beside it.
    const appRoutes = await appRoutesFor({
      "layout.tsx": ROOT_LAYOUT,
      "server/page.tsx": "export default function Server() { return null; }",
      "[dyn]/page.tsx": "export default function Dyn() { return null; }",
      "partial/page.tsx": "export default function Partial() { return null; }",
      "empty/page.tsx": "export default function Empty() { return null; }",
    });
    const rows = buildReportRows({
      appRoutes,
      cacheComponents: true,
      prerenderResult: {
        routes: [
          rendered("/server"),
          rendered("/:dyn", { path: "/[dyn]", fallback: true }),
          { route: "/partial", status: "skipped", reason: "dynamic", postponedShell: {} as never },
          { route: "/empty", status: "skipped", reason: "dynamic" },
        ],
      },
    });
    const out = formatBuildReport({ app: rows });

    expect(out).toMatch(/^[┌├└─] ○ \/server$/m);
    expect(out).toMatch(/^[┌├└─] ◐ \/\[dyn\]$/m);
    expect(out).toMatch(/^[┌├└─] ◐ \/partial$/m);
    // A shell that rendered nothing static is on demand.
    expect(out).toMatch(/^[┌├└─] ƒ \/empty$/m);
    expect(out).toContain(
      "◐  (Partial Prerender)  prerendered as static HTML with dynamic server-streamed content",
    );
  });

  it("classifies a route without prerender results from its source", async () => {
    // A build without a prerender phase has no results: a page is listed from
    // its segment config and the request-time APIs its page or layouts read.
    const appRoutes = await appRoutesFor({
      "layout.tsx": ROOT_LAYOUT,
      "page.tsx": "export default function Home() { return null; }",
      "account/page.tsx": `import { cookies } from "next/headers";\nexport default async function Account() { await cookies(); return null; }`,
      "search/page.tsx": "export default function Search({ searchParams }) { return null; }",
      "admin/layout.tsx": `import { headers } from "next/headers";\nexport default function Admin({ children }) { return children; }`,
      "admin/page.tsx": "export default function AdminHome() { return null; }",
      "blog/[slug]/page.tsx": BLOG_WITH_PARAMS,
      "forced/[slug]/page.tsx": `export const dynamic = "force-dynamic";\n${BLOG_WITH_PARAMS}`,
      "item/[id]/page.tsx": "export default function Item() { return null; }",
      "isr/page.tsx":
        "export const revalidate = 120;\nexport default function Isr() { return null; }",
    });
    const rows = buildReportRows({ appRoutes });
    const lineOf = (page: string) =>
      formatBuildReport({ app: rows })
        .split("\n")
        .find((line) => line.slice(4).split(/ {2,}/)[0] === page);

    expect(lineOf("/")?.slice(2, 3)).toBe("○");
    expect(lineOf("/account")?.slice(2, 3)).toBe("ƒ");
    expect(lineOf("/search")?.slice(2, 3)).toBe("ƒ");
    expect(lineOf("/admin")?.slice(2, 3)).toBe("ƒ");
    // generateStaticParams, its paths unknown without a prerender.
    expect(lineOf("/blog/[slug]")?.slice(2, 3)).toBe("●");
    expect(lineOf("/forced/[slug]")?.slice(2, 3)).toBe("ƒ");
    expect(lineOf("/item/[id]")?.slice(2, 3)).toBe("ƒ");
    expect(lineOf("/isr")?.split(/ {2,}/).slice(1)).toEqual(["2m", "1y"]);
  });
});

describe("printBuildReport prints Next.js's built-in pages", () => {
  let tmpRoot: string;

  afterEach(async () => {
    invalidateRouteCache(path.join(tmpRoot, "pages"));
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("lists a Pages-only build's /404 and its custom /_app", async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-report-builtins-"));
    const pagesDir = path.join(tmpRoot, "pages");
    await fs.mkdir(pagesDir, { recursive: true });
    await fs.writeFile(
      path.join(pagesDir, "index.tsx"),
      "export default function Page() { return <div>home</div>; }",
    );
    await fs.writeFile(
      path.join(pagesDir, "_app.tsx"),
      "export default function App({ Component, pageProps }) { return <Component {...pageProps} />; }",
    );

    const lines: string[] = [];
    const origLog = console.log;
    console.log = (msg: string) => lines.push(msg);
    try {
      invalidateRouteCache(pagesDir);
      await printBuildReport({
        root: tmpRoot,
        pageExtensions: ["tsx", "ts", "jsx", "js"],
        hasMiddleware: true,
      });
    } finally {
      console.log = origLog;
    }

    expect(lines.join("\n").split("\n")).toEqual([
      "",
      "Route (pages)",
      "┌ ○ /",
      "├   /_app",
      "└ ○ /404",
      "",
      "ƒ Proxy (Middleware)",
      "",
      "○  (Static)  prerendered as static content",
      "",
    ]);
  });
});

// ─── Durations (build/utils.ts printTreeView) ─────────────────────────────────

describe("formatBuildReport prerender durations", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const ssgPage = (durations: number[]): RouteRow =>
    reportRow("/p/[slug]", {
      isSSG: true,
      ssgPageRoutes: durations.map((_, index) => `/p/${"abcdefghi"[index]}`),
      ssgPageDurations: durations,
    });

  it("prints a page's time over 300ms, as Next.js's getPrettyDuration does", () => {
    vi.stubEnv("__NEXT_PRIVATE_DETERMINISTIC_BUILD_OUTPUT", "");
    const out = formatBuildReport({
      pages: [
        reportRow("/fast", { isStatic: true, pageDuration: 300 }),
        reportRow("/slow", { isStatic: true, pageDuration: 301 }),
      ],
    });
    expect(out.split("\n").slice(1, 3)).toEqual(["┌ ○ /fast", "└ ○ /slow (301 ms)"]);
  });

  it("previews the slowest generated paths, with the average of the rest", () => {
    vi.stubEnv("__NEXT_PRIVATE_DETERMINISTIC_BUILD_OUTPUT", "");
    const out = formatBuildReport({
      pages: [ssgPage([400, 1200, 310, 500, 350, 900, 700, 320, 330])],
    });
    expect(out.split("\n")).toEqual([
      "Route (pages)",
      "─   /p/[slug] (5010 ms)",
      "  ├ ● /p/b (1200 ms)",
      "  ├ ● /p/f (900 ms)",
      "  ├ ● /p/g (700 ms)",
      "  ├ ● /p/d (500 ms)",
      "  ├ ● /p/a (400 ms)",
      "  ├ ● /p/e (350 ms)",
      "  ├ ● /p/i (330 ms)",
      "  └ ● [+2 more paths] (avg 315 ms)",
      "",
      "●  (SSG)  prerendered as static HTML (uses getStaticProps)",
      "",
    ]);
  });

  it("leaves times out under __NEXT_PRIVATE_DETERMINISTIC_BUILD_OUTPUT, as Next.js does", () => {
    vi.stubEnv("__NEXT_PRIVATE_DETERMINISTIC_BUILD_OUTPUT", "1");
    const out = formatBuildReport({
      pages: [
        reportRow("/slow", { isStatic: true, pageDuration: 5000 }),
        ssgPage([400, 1200, 310, 500, 350, 900, 700, 320, 330]),
      ],
    });
    expect(out.split("\n").slice(1, 7)).toEqual([
      "┌   /p/[slug]",
      "│ ├ ● /p/a",
      "│ ├ ● /p/b",
      "│ ├ ● /p/c",
      "│ └ ● [+6 more paths]",
      "└ ○ /slow",
    ]);
  });

  it("takes each Pages path's time from the prerender", () => {
    const rows = buildReportRows({
      pageRoutes: [
        {
          pattern: "/",
          patternParts: ["/"],
          filePath: path.join(FIXTURES_PAGES, "index.tsx"),
          isDynamic: false,
          params: [],
        },
      ],
      prerenderResult: {
        routes: [
          {
            route: "/",
            status: "rendered",
            outputFiles: [],
            revalidate: false,
            router: "pages",
            duration: 450,
          },
        ],
      },
    });
    expect(rows[0].info.pageDuration).toBe(450);
  });
});

// ─── Colors (Next.js's lib/picocolors) ────────────────────────────────────────

describe("formatBuildReport colors", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function loadReport(env: Record<string, string>) {
    vi.resetModules();
    vi.stubEnv("__NEXT_PRIVATE_DETERMINISTIC_BUILD_OUTPUT", "");
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    return import("../packages/vinext/src/build/report.js");
  }

  const rows = (): RouteRow[] => [
    reportRow("/", { isStatic: true, pageDuration: 500 }),
    reportRow("/medium", { isStatic: true, pageDuration: 1500 }),
    reportRow("/slow", { isSSG: true, pageDuration: 2500 }),
  ];

  it("colors what Next.js colors, measuring cells without their colors", async () => {
    const report = await loadReport({ NO_COLOR: "", FORCE_COLOR: "1" });
    expect(report.formatBuildReport({ pages: rows() }).split("\n")).toEqual([
      "\x1b[4mRoute (pages)\x1b[24m",
      "┌ ○ / (\x1b[32m500 ms\x1b[39m)",
      "├ ○ /medium (\x1b[33m1500 ms\x1b[39m)",
      "└ ● /slow (\x1b[31m\x1b[1m2500 ms\x1b[22m\x1b[39m)",
      "",
      "○  (Static)  prerendered as static content",
      "●  (SSG)     prerendered as static HTML (uses \x1b[36mgetStaticProps\x1b[39m)",
      "",
    ]);
  });

  it("prints no colors under NO_COLOR, even with FORCE_COLOR", async () => {
    const report = await loadReport({ NO_COLOR: "1", FORCE_COLOR: "1" });
    expect(report.formatBuildReport({ pages: rows() })).not.toContain("\x1b[");
  });
});

// ─── Custom _app with getInitialProps (build/index.ts) ────────────────────────

describe("definesOwnGetInitialProps", () => {
  const tmpRoots: string[] = [];

  afterEach(async () => {
    for (const root of tmpRoots.splice(0)) await fs.rm(root, { recursive: true, force: true });
  });

  async function appDefines(files: Record<string, string>): Promise<boolean> {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-report-gip-"));
    tmpRoots.push(tmpRoot);
    for (const [file, code] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(tmpRoot, file)), { recursive: true });
      await fs.writeFile(path.join(tmpRoot, file), code);
    }
    return definesOwnGetInitialProps(path.join(tmpRoot, "pages", "_app.tsx"));
  }

  it("sees a getInitialProps assigned to, or declared on, the exported component", async () => {
    expect(
      await appDefines({
        "pages/_app.tsx": `import App from "next/app";
function MyApp({ Component, pageProps }) { return <Component {...pageProps} />; }
MyApp.getInitialProps = async (context) => App.getInitialProps(context);
export default MyApp;`,
      }),
    ).toBe(true);
    expect(
      await appDefines({
        "pages/_app.tsx": `import App from "next/app";
export default class MyApp extends App {
  static async getInitialProps(context) { return App.getInitialProps(context); }
}`,
      }),
    ).toBe(true);
  });

  it("follows a higher-order component and a relative re-export to the component", async () => {
    expect(
      await appDefines({
        "pages/_app.tsx": `import { appWithTranslation } from "next-i18next";
const MyApp = ({ Component, pageProps }) => <Component {...pageProps} />;
MyApp.getInitialProps = async () => ({ pageProps: {} });
export default appWithTranslation(MyApp);`,
      }),
    ).toBe(true);
    expect(
      await appDefines({
        "pages/_app.tsx": `export { default } from "../lib/app";`,
        "lib/app.tsx": `export default function MyApp({ Component, pageProps }) { return <Component {...pageProps} />; }
MyApp.getInitialProps = async () => ({ pageProps: {} });`,
      }),
    ).toBe(true);
  });

  it("doesn't count one the component only inherits, or another component's", async () => {
    // next/app's App defines `origGetInitialProps` as its own getInitialProps,
    // so Next.js's `hasCustomGetInitialProps` is false for a subclass.
    expect(
      await appDefines({
        "pages/_app.tsx": `import App from "next/app";
export default class MyApp extends App { render() { return null; } }`,
      }),
    ).toBe(false);
    expect(
      await appDefines({
        "pages/_app.tsx": `function Other() { return null; }
Other.getInitialProps = async () => ({});
export default function MyApp({ Component, pageProps }) { return <Component {...pageProps} />; }`,
      }),
    ).toBe(false);
  });
});

describe("printBuildReport with a custom _app or _error getInitialProps", () => {
  const tmpRoots: string[] = [];

  afterEach(async () => {
    for (const root of tmpRoots.splice(0)) {
      invalidateRouteCache(path.join(root, "pages"));
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  async function reportFor(files: Record<string, string>) {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-report-app-gip-"));
    tmpRoots.push(tmpRoot);
    const pagesDir = path.join(tmpRoot, "pages");
    for (const [file, code] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(pagesDir, file)), { recursive: true });
      await fs.writeFile(path.join(pagesDir, file), code);
    }
    const logs: string[] = [];
    const warnings: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((msg: string) => void logs.push(msg));
    const warn = vi
      .spyOn(console, "warn")
      .mockImplementation((msg: string) => void warnings.push(msg));
    try {
      invalidateRouteCache(pagesDir);
      await printBuildReport({ root: tmpRoot, pageExtensions: ["tsx", "ts", "jsx", "js"] });
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
    return { lines: logs.join("\n").split("\n"), warnings };
  }

  const INDEX = "export default function Page() { return <div>home</div>; }";
  const SSG =
    "export function getStaticProps() { return { props: {} }; }\nexport default function Ssg() { return null; }";

  it("marks every page without getStaticProps dynamic, and warns as Next.js does", async () => {
    // build/index.ts:2838-2844 adds a page to staticPages only while
    // `customAppGetInitialProps === false`, and /404 follows (3079-3082).
    const { lines, warnings } = await reportFor({
      "index.tsx": INDEX,
      "ssg.tsx": SSG,
      "_app.tsx": `import App from "next/app";
function MyApp({ Component, pageProps }) { return <Component {...pageProps} />; }
MyApp.getInitialProps = async (context) => App.getInitialProps(context);
export default MyApp;`,
    });

    expect(lines).toEqual([
      "",
      "Route (pages)",
      "┌ ƒ /",
      "├   /_app",
      "├ ƒ /404",
      "└ ● /ssg",
      "",
      "●  (SSG)      prerendered as static HTML (uses getStaticProps)",
      "ƒ  (Dynamic)  server-rendered on demand",
      "",
    ]);
    expect(warnings).toEqual([
      "Warning: You have opted-out of Automatic Static Optimization due to `getInitialProps` in `pages/_app`. This does not opt-out pages with `getStaticProps`",
      "Read more: https://nextjs.org/docs/messages/opt-out-auto-static-optimization\n",
    ]);
  });

  it("lists /404 dynamic when a custom _error with getInitialProps renders it", async () => {
    const errorPage = `function Error({ statusCode }) { return <p>{statusCode}</p>; }
Error.getInitialProps = ({ res, err }) => ({ statusCode: res ? res.statusCode : 404 });
export default Error;`;
    const withoutPages404 = await reportFor({ "index.tsx": INDEX, "_error.tsx": errorPage });
    expect(withoutPages404.lines).toContain("└ ƒ /404");
    expect(withoutPages404.warnings).toEqual([]);

    // A pages/404 renders it instead.
    const withPages404 = await reportFor({
      "index.tsx": INDEX,
      "404.tsx": "export default function NotFound() { return null; }",
      "_error.tsx": errorPage,
    });
    expect(withPages404.lines).toContain("└ ○ /404");
  });
});
