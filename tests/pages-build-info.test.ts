// What Next.js's build reads off the loaded page, `_app` and `_error` modules
// (build/utils.ts:1039-1104 `isPageStatic` and 1211-1242
// `hasCustomGetInitialProps`, called from build/index.ts:2377-2387, 2422-2429
// and 2922-2924), read the same way from the modules the built Pages server
// loaded, and the prerender and report that classify pages by it.
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";
import App from "../packages/vinext/src/shims/app.js";
import ErrorComponent from "../packages/vinext/src/shims/error.js";
import {
  hasCustomGetInitialProps,
  parsePagesBuildInfo,
  resolvePagesBuildInfo,
  type PagesPageExports,
} from "../packages/vinext/src/server/pages-build-info.js";
import { handleAppPrerenderEndpoint } from "../packages/vinext/src/server/app-prerender-endpoints.js";
import {
  VINEXT_PRERENDER_NOT_FOUND_PATH,
  VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH,
  VINEXT_PRERENDER_REWRITTEN_HEADER,
} from "../packages/vinext/src/server/headers.js";
import { prerenderPages } from "../packages/vinext/src/build/prerender.js";
import { pagesRouter } from "../packages/vinext/src/routing/pages-router.js";
import { resolveNextConfig } from "../packages/vinext/src/config/next-config.js";
import { readBuiltPagesBuildInfo } from "../packages/vinext/src/build/run-prerender.js";
import {
  classifyPagesRoute,
  classifyPagesRouteFromBuild,
  definesOwnGetInitialProps,
  printBuildReport,
} from "../packages/vinext/src/build/report.js";
import { buildPagesFixture } from "./helpers.js";

const ALIAS_FIXTURE = path.resolve(import.meta.dirname, "fixtures/pages-app-gip-alias");

// The report's lines are compared without ANSI colors (utils/picocolors.ts
// reads NO_COLOR when report.ts loads).
const previousNoColor = vi.hoisted(() => {
  const previous = process.env.NO_COLOR;
  process.env.NO_COLOR = "1";
  return previous;
});
afterAll(() => {
  if (previousNoColor === undefined) delete process.env.NO_COLOR;
  else process.env.NO_COLOR = previousNoColor;
});

describe("hasCustomGetInitialProps", () => {
  it("is false for next/app and next/error themselves", () => {
    expect(hasCustomGetInitialProps(App)).toBe(false);
    expect(hasCustomGetInitialProps(ErrorComponent)).toBe(false);
  });

  it("is false for a component that only inherits next/app's", () => {
    class MyApp extends App {}
    expect(hasCustomGetInitialProps(MyApp)).toBe(false);
  });

  it("is true for a class or function component with its own", () => {
    class MyApp extends App {
      static override async getInitialProps() {
        return { pageProps: {} };
      }
    }
    function FunctionApp() {
      return null;
    }
    FunctionApp.getInitialProps = async () => ({ pageProps: {} });

    expect(hasCustomGetInitialProps(MyApp)).toBe(true);
    expect(hasCustomGetInitialProps(FunctionApp)).toBe(true);
  });

  it("follows what a higher-order component hoists, as the loaded module has it", () => {
    // hoist-non-react-statics copies both statics, so a wrapped App that only
    // inherits next/app's still has none of its own.
    const hoist = (Wrapped: typeof App) => {
      function WithProvider() {
        return null;
      }
      WithProvider.getInitialProps = Wrapped.getInitialProps;
      WithProvider.origGetInitialProps = Wrapped.origGetInitialProps;
      return WithProvider;
    };
    class Inherits extends App {}
    class Own extends App {
      static override async getInitialProps() {
        return { pageProps: {} };
      }
    }

    expect(hasCustomGetInitialProps(hoist(Inherits))).toBe(false);
    expect(hasCustomGetInitialProps(hoist(Own))).toBe(true);
  });

  it("is false for a value that isn't a component", () => {
    expect(hasCustomGetInitialProps(null)).toBe(false);
    expect(hasCustomGetInitialProps(undefined)).toBe(false);
    expect(hasCustomGetInitialProps("App")).toBe(false);
  });
});

describe("resolvePagesBuildInfo", () => {
  function Page() {
    return null;
  }

  it("finds nothing without a custom _app or _error", () => {
    expect(
      resolvePagesBuildInfo({ appComponent: null, customErrorModule: null, pageRoutes: [] }),
    ).toEqual({ customAppGetInitialProps: false, nonStaticErrorPage: false, pages: {} });
  });

  it("reads the custom _app's own getInitialProps", () => {
    const MyApp = () => null;
    MyApp.getInitialProps = async () => ({ pageProps: {} });
    expect(
      resolvePagesBuildInfo({ appComponent: MyApp, customErrorModule: null, pageRoutes: [] }),
    ).toEqual({ customAppGetInitialProps: true, nonStaticErrorPage: false, pages: {} });
  });

  it("reads each page's exports as isPageStatic does, by route pattern", () => {
    // build/utils.ts:1044-1047 reads truthiness off the loaded module.
    function WithInitialProps() {
      return null;
    }
    WithInitialProps.getInitialProps = async () => ({});
    const info = resolvePagesBuildInfo({
      appComponent: null,
      customErrorModule: null,
      pageRoutes: [
        { pattern: "/", module: { default: Page } },
        { pattern: "/gip", module: { default: WithInitialProps } },
        {
          pattern: "/posts/:slug",
          module: { default: Page, getStaticProps: async () => ({}), getStaticPaths: () => ({}) },
        },
        { pattern: "/ssr", module: { default: Page, getServerSideProps: async () => ({}) } },
        // A module the server hasn't loaded has nothing to read.
        { pattern: "/unloaded", module: null },
      ],
    });
    const none = {
      getInitialProps: false,
      getStaticProps: false,
      getStaticPaths: false,
      getServerSideProps: false,
    };
    expect(info.pages).toEqual({
      "/": none,
      "/gip": { ...none, getInitialProps: true },
      "/posts/:slug": { ...none, getStaticProps: true, getStaticPaths: true },
      "/ssr": { ...none, getServerSideProps: true },
      "/unloaded": none,
    });
  });

  it("marks an _error with its own getInitialProps, or getServerSideProps, non-static", () => {
    const OwnError = () => null;
    OwnError.getInitialProps = () => ({ statusCode: 404 });

    expect(
      resolvePagesBuildInfo({
        appComponent: null,
        customErrorModule: { default: OwnError },
        pageRoutes: [],
      }).nonStaticErrorPage,
    ).toBe(true);
    expect(
      resolvePagesBuildInfo({
        appComponent: null,
        customErrorModule: { default: Page, getServerSideProps: async () => ({ props: {} }) },
        pageRoutes: [],
      }).nonStaticErrorPage,
    ).toBe(true);
    // One that re-exports next/error has none of its own.
    expect(
      resolvePagesBuildInfo({
        appComponent: null,
        customErrorModule: { default: ErrorComponent },
        pageRoutes: [],
      }).nonStaticErrorPage,
    ).toBe(false);
    expect(
      resolvePagesBuildInfo({
        appComponent: null,
        customErrorModule: { default: Page },
        pageRoutes: [],
      }).nonStaticErrorPage,
    ).toBe(false);
  });
});

describe("parsePagesBuildInfo", () => {
  it("accepts the endpoint's answer and nothing else", () => {
    const page = {
      getInitialProps: false,
      getStaticProps: true,
      getStaticPaths: false,
      getServerSideProps: false,
    };
    const info = {
      customAppGetInitialProps: true,
      nonStaticErrorPage: false,
      pages: { "/": page },
    };
    expect(parsePagesBuildInfo(info)).toEqual(info);
    expect(parsePagesBuildInfo({ customAppGetInitialProps: true })).toBeNull();
    expect(parsePagesBuildInfo({ ...info, nonStaticErrorPage: "false" })).toBeNull();
    expect(parsePagesBuildInfo({ ...info, pages: undefined })).toBeNull();
    expect(parsePagesBuildInfo({ ...info, pages: [page] })).toBeNull();
    expect(
      parsePagesBuildInfo({ ...info, pages: { "/": { ...page, getStaticProps: "yes" } } }),
    ).toBeNull();
    expect(parsePagesBuildInfo({ error: "boom" })).toBeNull();
    expect(parsePagesBuildInfo(null)).toBeNull();
  });
});

describe("the pages-build-info prerender endpoint", () => {
  const request = new Request(`http://localhost${VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH}`);
  const info = { customAppGetInitialProps: true, nonStaticErrorPage: false, pages: {} };

  it("answers with the Pages server's build info during the prerender", async () => {
    const response = await handleAppPrerenderEndpoint(request, {
      isPrerenderEnabled: () => true,
      loadPagesBuildInfo: async () => info,
      pathname: VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH,
      staticParamsMap: {},
    });
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual(info);
  });

  it("is a 404 outside the prerender and absent without a Pages server", async () => {
    const outside = await handleAppPrerenderEndpoint(request, {
      isPrerenderEnabled: () => false,
      loadPagesBuildInfo: async () => info,
      pathname: VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH,
      staticParamsMap: {},
    });
    expect(outside?.status).toBe(404);

    const withoutPages = await handleAppPrerenderEndpoint(request, {
      isPrerenderEnabled: () => true,
      pathname: VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH,
      staticParamsMap: {},
    });
    expect(withoutPages).toBeNull();
  });

  it("answers a 500 with the error the _app module threw as it loaded", async () => {
    const response = await handleAppPrerenderEndpoint(request, {
      isPrerenderEnabled: () => true,
      loadPagesBuildInfo: async () => {
        throw new Error("_app failed to load");
      },
      pathname: VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH,
      staticParamsMap: {},
    });
    expect(response?.status).toBe(500);
    expect(await response?.text()).toContain("_app failed to load");
  });
});

describe("pages, an _app and an _error imported through a tsconfig path alias", () => {
  it("are classified off the built modules, as Next.js classifies them", async () => {
    const pagesBundlePath = await buildPagesFixture(ALIAS_FIXTURE);
    const file = (name: string) => path.join(ALIAS_FIXTURE, "pages", name);
    try {
      // The source reader follows relative imports and named exports only, so
      // it can't see what the aliased modules define.
      expect(definesOwnGetInitialProps(file("_app.tsx"))).toBe(false);
      expect(definesOwnGetInitialProps(file("_error.tsx"))).toBe(false);
      expect(classifyPagesRoute(file("aliased-ssg.tsx"))).toEqual({ type: "static" });
      expect(classifyPagesRoute(file("aliased-ssr.tsx"))).toEqual({ type: "static" });

      const pagesBuildInfo = await readBuiltPagesBuildInfo({
        root: ALIAS_FIXTURE,
        pagesBundlePath,
      });
      expect(pagesBuildInfo).toMatchObject({
        customAppGetInitialProps: true,
        nonStaticErrorPage: true,
        pages: {
          "/": { getStaticProps: false, getServerSideProps: false },
          "/aliased-ssg": { getStaticProps: true, getServerSideProps: false },
          "/aliased-ssr": { getStaticProps: false, getServerSideProps: true },
        },
      });
      const pages = pagesBuildInfo?.pages ?? {};
      expect(classifyPagesRouteFromBuild(file("aliased-ssg.tsx"), pages["/aliased-ssg"])).toEqual({
        hasStaticProps: true,
        type: "static",
      });
      expect(classifyPagesRouteFromBuild(file("aliased-ssr.tsx"), pages["/aliased-ssr"])).toEqual({
        hasServerSideProps: true,
        type: "ssr",
      });

      // The report then lists every page without getStaticProps dynamic, keeps
      // the aliased getStaticProps page SSG, and prints Next.js's opt-out
      // warning.
      const logs: string[] = [];
      const warnings: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((msg: string) => void logs.push(msg));
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation((msg: string) => void warnings.push(msg));
      try {
        await printBuildReport({
          root: ALIAS_FIXTURE,
          pageExtensions: ["tsx", "ts", "jsx", "js"],
          pagesBuildInfo,
        });
      } finally {
        log.mockRestore();
        warn.mockRestore();
      }
      const lines = logs.join("\n").split("\n");
      expect(lines).toContain("┌ ƒ /");
      expect(lines).toContain("├ ƒ /404");
      expect(lines).toContain("├ ● /aliased-ssg");
      expect(lines).toContain("└ ƒ /aliased-ssr");
      expect(warnings[0]).toContain(
        "You have opted-out of Automatic Static Optimization due to `getInitialProps` in `pages/_app`.",
      );

      // Without the build's secret the server refuses, and pages are
      // classified from their source with a warning rather than failing the
      // build.
      fs.rmSync(path.join(path.dirname(pagesBundlePath), "vinext-server.json"));
      const refused: string[] = [];
      const refusedWarn = vi
        .spyOn(console, "warn")
        .mockImplementation((msg: string) => void refused.push(msg));
      try {
        expect(
          await readBuiltPagesBuildInfo({ root: ALIAS_FIXTURE, pagesBundlePath }),
        ).toBeUndefined();
      } finally {
        refusedWarn.mockRestore();
      }
      expect(refused.join("\n")).toContain(VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH);
    } finally {
      fs.rmSync(path.dirname(path.dirname(pagesBundlePath)), { recursive: true, force: true });
    }
  }, 120_000);
});

describe("classifyPagesRouteFromBuild", () => {
  const exportsOf = (overrides: Partial<PagesPageExports>): PagesPageExports => ({
    getInitialProps: false,
    getStaticProps: false,
    getStaticPaths: false,
    getServerSideProps: false,
    ...overrides,
  });

  it("reads the source when the built module's exports are missing", () => {
    // A file that doesn't exist reads as unknown, like classifyPagesRoute.
    expect(classifyPagesRouteFromBuild("/nowhere/pages/missing.tsx", undefined)).toEqual({
      type: "unknown",
    });
  });

  it("classifies by the built exports, and keeps API routes by their path", () => {
    const file = path.join(ALIAS_FIXTURE, "pages/index.tsx");
    expect(classifyPagesRouteFromBuild(file, exportsOf({}))).toEqual({ type: "static" });
    expect(classifyPagesRouteFromBuild(file, exportsOf({ getServerSideProps: true }))).toEqual({
      hasServerSideProps: true,
      type: "ssr",
    });
    expect(classifyPagesRouteFromBuild(file, exportsOf({ getStaticProps: true }))).toEqual({
      hasStaticProps: true,
      type: "static",
    });
    expect(
      classifyPagesRouteFromBuild(
        "/project/pages/api/items.ts",
        exportsOf({ getStaticProps: true }),
      ),
    ).toEqual({ type: "api" });
  });
});

// `next build` prerenders only static pages and pages with getStaticProps
// (build/utils.ts:1092-1095, build/index.ts:2838-2844 and 3079-3082); its
// static export renders every page (build/index.ts writeFullyStaticExport).
describe("prerenderPages and getInitialProps", () => {
  const none: PagesPageExports = {
    getInitialProps: false,
    getStaticProps: false,
    getStaticPaths: false,
    getServerSideProps: false,
  };

  async function prerenderWith(options: {
    files: Record<string, string>;
    /** The Pages server's answer; `null` refuses, so the source is read. */
    buildInfo: {
      customAppGetInitialProps: boolean;
      nonStaticErrorPage: boolean;
      pages: Record<string, PagesPageExports>;
    } | null;
    mode: "default" | "export";
  }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-prerender-gip-"));
    const pagesDir = path.join(root, "pages");
    for (const [name, code] of Object.entries(options.files)) {
      fs.mkdirSync(path.dirname(path.join(pagesDir, name)), { recursive: true });
      fs.writeFileSync(path.join(pagesDir, name), code);
    }
    const requested: string[] = [];
    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH) {
        if (options.buildInfo === null) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(options.buildInfo));
        return;
      }
      requested.push(url.pathname);
      res.setHeader(VINEXT_PRERENDER_REWRITTEN_HEADER, "0");
      res.setHeader("Content-Type", "text/html");
      if (url.pathname === VINEXT_PRERENDER_NOT_FOUND_PATH) res.statusCode = 404;
      res.end(`<html>${url.pathname}</html>`);
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (address && typeof address === "object") resolve(address.port);
      });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await prerenderPages({
        mode: options.mode,
        routes: await pagesRouter(pagesDir),
        apiRoutes: [],
        pagesDir,
        outDir: path.join(root, "out"),
        config: await resolveNextConfig(options.mode === "export" ? { output: "export" } : {}),
        _prodServer: { port },
        _prerenderSecret: "test-secret",
      });
      const statusOf = (route: string) => result.routes.find((entry) => entry.route === route);
      return { requested: requested.sort(), statusOf };
    } finally {
      warn.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  const PAGE = "export default function Page() { return null; }\n";
  const SSG = `${PAGE}export function getStaticProps() { return { props: {} }; }\n`;

  it("leaves a page whose built component has getInitialProps out of the prerender", async () => {
    // The source shows no getInitialProps: only the built module has it.
    const { requested, statusOf } = await prerenderWith({
      files: { "index.tsx": PAGE, "gip.tsx": PAGE, "ssg.tsx": SSG },
      buildInfo: {
        customAppGetInitialProps: false,
        nonStaticErrorPage: false,
        pages: {
          "/": none,
          "/gip": { ...none, getInitialProps: true },
          "/ssg": { ...none, getStaticProps: true },
        },
      },
      mode: "default",
    });
    expect(statusOf("/gip")).toMatchObject({ status: "skipped", reason: "ssr" });
    expect(statusOf("/")).toMatchObject({ status: "rendered" });
    expect(statusOf("/ssg")).toMatchObject({ status: "rendered" });
    expect(requested).toEqual(["/", "/ssg"]);
  });

  it("leaves every page without getStaticProps, and the 404 page, out under an _app with getInitialProps", async () => {
    const { requested, statusOf } = await prerenderWith({
      files: { "_app.tsx": PAGE, "404.tsx": PAGE, "index.tsx": PAGE, "ssg.tsx": SSG },
      buildInfo: {
        customAppGetInitialProps: true,
        nonStaticErrorPage: false,
        pages: { "/": none, "/404": none, "/ssg": { ...none, getStaticProps: true } },
      },
      mode: "default",
    });
    expect(statusOf("/")).toMatchObject({ status: "skipped", reason: "ssr" });
    expect(statusOf("/ssg")).toMatchObject({ status: "rendered" });
    expect(statusOf("/404")).toBeUndefined();
    expect(requested).toEqual(["/ssg"]);
  });

  it("leaves the 404 page out when a non-static _error renders it", async () => {
    const { requested } = await prerenderWith({
      files: { "_error.tsx": PAGE, "index.tsx": PAGE },
      buildInfo: {
        customAppGetInitialProps: false,
        nonStaticErrorPage: true,
        pages: { "/": none },
      },
      mode: "default",
    });
    expect(requested).toEqual(["/"]);
  });

  it("renders getInitialProps pages and the 404 page in a static export", async () => {
    const { requested, statusOf } = await prerenderWith({
      files: { "_app.tsx": PAGE, "404.tsx": PAGE, "index.tsx": PAGE, "gip.tsx": PAGE },
      buildInfo: {
        customAppGetInitialProps: true,
        nonStaticErrorPage: false,
        pages: { "/": none, "/404": none, "/gip": { ...none, getInitialProps: true } },
      },
      mode: "export",
    });
    expect(statusOf("/")).toMatchObject({ status: "rendered" });
    expect(statusOf("/gip")).toMatchObject({ status: "rendered" });
    expect(requested).toEqual(["/", VINEXT_PRERENDER_NOT_FOUND_PATH, "/gip"].sort());
  });

  it("reads getInitialProps from the source when the server can't answer", async () => {
    const { requested, statusOf } = await prerenderWith({
      files: {
        "index.tsx": PAGE,
        "gip.tsx":
          "function Page() { return null; }\nPage.getInitialProps = async () => ({});\nexport default Page;\n",
      },
      buildInfo: null,
      mode: "default",
    });
    expect(statusOf("/gip")).toMatchObject({ status: "skipped", reason: "ssr" });
    expect(requested).toEqual(["/"]);
  });

  // `next build` collects every page's data before it renders any
  // (build/utils.ts:1049-1061 and 1117-1123), so the build fails first.
  it.each(["default", "export"] as const)(
    "fails the %s build on a page whose built component has getInitialProps beside getStaticProps",
    async (mode) => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(
          prerenderWith({
            files: { "index.tsx": PAGE, "posts/[id].tsx": SSG },
            buildInfo: {
              customAppGetInitialProps: false,
              nonStaticErrorPage: false,
              pages: {
                "/": none,
                "/posts/:id": { ...none, getInitialProps: true, getStaticProps: true },
              },
            },
            mode,
          }),
        ).rejects.toThrow(new Error("Failed to collect page data for /posts/[id]"));
        expect(error).toHaveBeenCalledWith(
          new Error(
            "You can not use getInitialProps with getStaticProps. To use SSG, please remove your getInitialProps",
          ),
        );
      } finally {
        error.mockRestore();
      }
    },
  );

  // build/index.ts:2852-2861. An app whose only page is `/404` asks too.
  it("fails the build on a pages/404 whose built component has getInitialProps", async () => {
    await expect(
      prerenderWith({
        files: { "404.tsx": PAGE },
        buildInfo: {
          customAppGetInitialProps: false,
          nonStaticErrorPage: false,
          pages: { "/404": { ...none, getInitialProps: true } },
        },
        mode: "default",
      }),
    ).rejects.toThrow(
      new Error(
        "`pages/404` can not have getInitialProps/getServerSideProps, https://nextjs.org/docs/messages/404-get-initial-props",
      ),
    );
  });

  // export/routes/pages.ts:50-52, with the page as Next.js names it.
  it("fails a getServerSideProps page in a static export with Next.js's message", async () => {
    const { requested, statusOf } = await prerenderWith({
      files: { "index.tsx": PAGE, "posts/[id].tsx": PAGE },
      buildInfo: {
        customAppGetInitialProps: false,
        nonStaticErrorPage: false,
        pages: { "/": none, "/posts/:id": { ...none, getServerSideProps: true } },
      },
      mode: "export",
    });
    expect(statusOf("/posts/:id")).toEqual({
      route: "/posts/:id",
      status: "error",
      error:
        "Error for page /posts/[id]: pages with `getServerSideProps` can not be exported. See more info here: https://nextjs.org/docs/messages/gssp-export",
    });
    expect(requested).toEqual(["/"]);
  });
});
