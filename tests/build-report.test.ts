/**
 * Build report tests — verifies route classification, formatting, and sorting.
 *
 * Tests the static export detection helpers and the classification
 * logic for both Pages Router and App Router routes, using real fixture files
 * where integration testing is needed.
 */
import { describe, it, expect, afterEach } from "vite-plus/test";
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
  buildReportRows,
  detectRequestTimeApiUsage,
  formatBuildReport,
  printBuildReport,
} from "../packages/vinext/src/build/report.js";
import { appRouter, invalidateAppRouteCache } from "../packages/vinext/src/routing/app-router.js";
import { invalidateRouteCache } from "../packages/vinext/src/routing/pages-router.js";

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

  it("sorts routes by path (filesystem order)", () => {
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
    const patterns = rows.map((r) => r.pattern);
    // Alphabetical path order: /, /api/hello, /isr-test, /ssr
    expect(patterns).toEqual(["/", "/api/hello", "/isr-test", "/ssr"]);
  });

  it("sorts routes with mixed types alphabetically by path", () => {
    const pageRoutes = [
      {
        pattern: "/zzz",
        patternParts: [],
        filePath: path.join(FIXTURES_PAGES, "index.tsx"),
        isDynamic: false,
        params: [],
      },
      {
        pattern: "/aaa",
        patternParts: [],
        filePath: path.join(FIXTURES_PAGES, "about.tsx"),
        isDynamic: false,
        params: [],
      },
    ];
    const rows = buildReportRows({ pageRoutes });
    expect(rows[0].pattern).toBe("/aaa");
    expect(rows[1].pattern).toBe("/zzz");
  });

  it("classifies layout-only parallel-slot app routes from their render entry", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(FIXTURES_APP);
    const rows = buildReportRows({ appRoutes: routes });

    expect(rows.find((row) => row.pattern === "/parallel-nested/home")).toMatchObject({
      pattern: "/parallel-nested/home",
      type: "unknown",
    });
    expect(rows.find((row) => row.pattern === "/slot-collision")).toMatchObject({
      pattern: "/slot-collision",
      type: "unknown",
    });
  });
});

// ─── formatBuildReport ────────────────────────────────────────────────────────

describe("formatBuildReport", () => {
  it("returns empty string for empty rows", () => {
    expect(formatBuildReport([])).toBe("");
  });

  it("includes router label in header", () => {
    const rows = [{ pattern: "/", type: "static" as const }];
    expect(formatBuildReport(rows, "pages")).toContain("Route (pages)");
    expect(formatBuildReport(rows, "app")).toContain("Route (app)");
  });

  it("uses ○ symbol for static routes", () => {
    const rows = [{ pattern: "/", type: "static" as const }];
    expect(formatBuildReport(rows)).toContain("○");
  });

  it("prints ISR routes with Next.js's static symbol, not ◐", () => {
    // ◐ is Next.js's Partial Prerender (build/utils.ts getTreeViewSymbol).
    const rows = [{ pattern: "/blog", type: "isr" as const, revalidate: 60 }];
    expect(formatBuildReport(rows)).toContain("─ ○ /blog");
    expect(formatBuildReport(rows)).not.toContain("◐");
  });

  it("uses ◐ symbol for partially prerendered routes", () => {
    const rows = [{ pattern: "/:dyn", type: "ppr" as const }];
    const out = formatBuildReport(rows);
    expect(out).toContain("◐ /[dyn]");
    expect(out).toContain(
      "◐  (Partial Prerender)  prerendered as static HTML with dynamic server-streamed content",
    );
  });

  it("uses ƒ symbol for dynamic (SSR) routes", () => {
    const rows = [{ pattern: "/dashboard", type: "ssr" as const }];
    expect(formatBuildReport(rows)).toContain("ƒ");
  });

  it("prints API routes as dynamic, like Next.js", () => {
    const rows = [{ pattern: "/api/hello", type: "api" as const }];
    expect(formatBuildReport(rows)).toContain("─ ƒ /api/hello");
    expect(formatBuildReport(rows)).not.toContain("λ");
  });

  it("includes ISR revalidate interval in seconds", () => {
    const rows = [{ pattern: "/blog", type: "isr" as const, revalidate: 60 }];
    const out = formatBuildReport(rows);
    expect(out).toContain("60s");
  });

  it("uses ┌ for first row, ├ for middle rows, └ for last row", () => {
    const rows = [
      { pattern: "/", type: "static" as const },
      { pattern: "/about", type: "static" as const },
      { pattern: "/contact", type: "static" as const },
    ];
    const out = formatBuildReport(rows);
    const tableLines = out.split("\n").filter((l) => l.includes("○"));
    expect(tableLines[0]).toContain("┌");
    expect(tableLines[1]).toContain("├");
    expect(tableLines[2]).toContain("└");
  });

  it("uses - for a single-route table (not └)", () => {
    const rows = [{ pattern: "/", type: "static" as const }];
    const out = formatBuildReport(rows);
    expect(out).toContain("─ ○ /");
  });

  it("prints Next.js's legend rows for only the symbols that appear", () => {
    const rows = [
      { pattern: "/", type: "static" as const },
      { pattern: "/api/x", type: "api" as const },
    ];
    const out = formatBuildReport(rows);
    expect(out).toContain("○  (Static)   prerendered as static content");
    expect(out).toContain("ƒ  (Dynamic)  server-rendered on demand");
    expect(out).not.toContain("(SSG)");
    expect(out).not.toContain("(Partial Prerender)");
  });

  it("orders the legend as Next.js does: Static, SSG, Partial Prerender, Dynamic", () => {
    const rows = [
      { pattern: "/", type: "static" as const },
      { pattern: "/blog", type: "isr" as const, revalidate: 60 },
      { pattern: "/dash", type: "ssr" as const },
      { pattern: "/docs/:slug", type: "static" as const, prerenderedPaths: ["/docs/a"] },
      { pattern: "/shell/:id", type: "ppr" as const },
    ];
    const out = formatBuildReport(rows);
    const legend = out.split("\n").filter((line) => /^ {2}[○●◐ƒ] {2}\(/.test(line));
    expect(legend.map((line) => line.trim().slice(0, 1))).toEqual(["○", "●", "◐", "ƒ"]);
    expect(out).toContain("(uses generateStaticParams)");
    expect(formatBuildReport(rows, "pages")).toContain("(uses getStaticProps)");
  });

  it("does not print unknown note when no unknown routes", () => {
    const rows = [{ pattern: "/", type: "static" as const }];
    expect(formatBuildReport(rows)).not.toContain("could not be classified");
  });

  it("prints explanatory note when unknown routes are present", () => {
    const rows = [
      { pattern: "/", type: "static" as const },
      { pattern: "/about", type: "unknown" as const },
    ];
    const out = formatBuildReport(rows);
    expect(out).toContain("?  (Unknown)");
    expect(out).toContain("could not be classified");
    expect(out).toContain("future release");
  });

  it("produces the full expected format for a mixed set of routes", () => {
    // rows are pre-sorted by path (as buildReportRows would produce)
    const rows = [
      { pattern: "/", type: "static" as const },
      { pattern: "/api/posts", type: "api" as const },
      { pattern: "/blog/:slug", type: "isr" as const, revalidate: 60 },
      { pattern: "/dashboard", type: "ssr" as const },
    ];
    const out = formatBuildReport(rows, "pages");
    expect(out.split("\n").map((line) => line.trimEnd())).toEqual([
      "  Route (pages)",
      "  ┌ ○ /",
      "  ├ ƒ /api/posts",
      "  ├ ○ /blog/[slug]  (60s)",
      "  └ ƒ /dashboard",
      "",
      "  ○  (Static)   prerendered as static content",
      "  ƒ  (Dynamic)  server-rendered on demand",
    ]);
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

describe("buildReportRows with prerender details", () => {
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

  it("reports an unclassified route as dynamic when its page or layout reads request data", async () => {
    const appRoutes = await appRoutesFor({
      "layout.tsx": "export default function Root({ children }) { return children; }",
      "page.tsx": "export default function Home() { return null; }",
      "account/page.tsx": `import { cookies } from "next/headers";\nexport default async function Account() { await cookies(); return null; }`,
      "search/page.tsx": "export default function Search({ searchParams }) { return null; }",
      "admin/layout.tsx": `import { headers } from "next/headers";\nexport default function Admin({ children }) { return children; }`,
      "admin/page.tsx": "export default function AdminHome() { return null; }",
    });
    const rows = buildReportRows({ appRoutes });
    const typeOf = (pattern: string) => rows.find((row) => row.pattern === pattern)?.type;

    expect(typeOf("/")).toBe("unknown");
    expect(typeOf("/account")).toBe("ssr");
    expect(typeOf("/search")).toBe("ssr");
    expect(typeOf("/admin")).toBe("ssr");
  });

  it("lists the paths the prerender generated for a dynamic route", async () => {
    const appRoutes = await appRoutesFor({
      "layout.tsx": "export default function Root({ children }) { return children; }",
      "blog/[slug]/page.tsx":
        "export function generateStaticParams() { return []; }\nexport default function Post() { return null; }",
    });
    const rendered = (route: string, extra: object = {}) => ({
      route,
      status: "rendered" as const,
      outputFiles: [],
      revalidate: false as const,
      router: "app" as const,
      ...extra,
    });
    const rows = buildReportRows({
      appRoutes,
      prerenderResult: {
        routes: [
          rendered("/blog/:slug", { path: "/blog/a" }),
          rendered("/blog/:slug", { path: "/blog/b" }),
          rendered("/blog/:slug", { path: "/blog/[slug]", fallback: true }),
        ],
      },
    });

    expect(rows.find((row) => row.pattern === "/blog/:slug")).toEqual({
      pattern: "/blog/:slug",
      type: "static",
      revalidate: undefined,
      prerenderedPaths: ["/blog/a", "/blog/b"],
    });
  });

  it("reports a route whose Cache Components shell postponed as a partial prerender", async () => {
    // test/e2e/app-dir/cache-components-errors/module-scope.test.ts expects
    // "◐ /[dyn]" for a dynamic route without generateStaticParams, whose
    // fallback shell postpones, and "○" for the static pages beside it.
    const appRoutes = await appRoutesFor({
      "layout.tsx": "export default function Root({ children }) { return children; }",
      "server/page.tsx": "export default function Server() { return null; }",
      "[dyn]/page.tsx": "export default function Dyn() { return null; }",
      "partial/page.tsx": "export default function Partial() { return null; }",
    });
    const rows = buildReportRows({
      appRoutes,
      prerenderResult: {
        routes: [
          {
            route: "/server",
            status: "rendered",
            outputFiles: [],
            revalidate: false,
            router: "app",
          },
          {
            route: "/:dyn",
            status: "rendered",
            outputFiles: [],
            revalidate: false,
            router: "app",
            path: "/[dyn]",
            fallback: true,
          },
          {
            route: "/partial",
            status: "skipped",
            reason: "dynamic",
            postponedShell: {} as never,
          },
        ],
      },
    });
    const typeOf = (pattern: string) => rows.find((row) => row.pattern === pattern)?.type;

    expect(typeOf("/server")).toBe("static");
    expect(typeOf("/:dyn")).toBe("ppr");
    expect(typeOf("/partial")).toBe("ppr");
    const out = formatBuildReport(rows);
    expect(out).toContain("○ /server");
    expect(out).toContain("◐ /[dyn]");
  });
});

describe("formatBuildReport with generated paths", () => {
  it("prints a static route with generated paths as SSG with a Next.js-style preview", () => {
    const out = formatBuildReport([
      { pattern: "/", type: "static" },
      {
        pattern: "/blog/:slug",
        type: "static",
        prerenderedPaths: ["/blog/a", "/blog/b", "/blog/c", "/blog/d", "/blog/e"],
      },
      { pattern: "/docs/:slug", type: "static", prerenderedPaths: ["/a", "/b", "/c", "/d"] },
    ]);

    expect(out.split("\n").map((line) => line.trimEnd())).toEqual([
      "  Route (app)",
      "  ┌ ○ /",
      "  ├ ● /blog/[slug]",
      "  │ ├ /blog/a",
      "  │ ├ /blog/b",
      "  │ ├ /blog/c",
      "  │ └ [+2 more paths]",
      "  └ ● /docs/[slug]",
      "    ├ /a",
      "    ├ /b",
      "    ├ /c",
      "    └ /d",
      "",
      "  ○  (Static)  prerendered as static content",
      "  ●  (SSG)     prerendered as static HTML (uses generateStaticParams)",
    ]);
  });
});
