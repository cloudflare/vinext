// The build errors `next build` raises from what the loaded Pages Router
// modules export: a page that asks for its data two ways
// (build/utils.ts:1049-1061, failed at 1117-1123) and a `pages/404` or
// `pages/500` that depends on the request (build/index.ts:2852-2880), with
// the messages of lib/constants.ts:77-85.
import type { ViteBuilder } from "vite";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { BuildLifecycleContext } from "../packages/vinext/src/build/lifecycle.js";
import type { PagesBuildInfo, PagesPageExports } from "../packages/vinext/src/server/pages-build-info.js";
import {
  assertPagesBuildInfoValid,
  SERVER_PROPS_EXPORT_ERROR,
  SERVER_PROPS_GET_INIT_PROPS_CONFLICT,
  SERVER_PROPS_SSG_CONFLICT,
  SSG_GET_INITIAL_PROPS_CONFLICT,
  STATIC_STATUS_PAGE_GET_INITIAL_PROPS_ERROR,
} from "../packages/vinext/src/build/pages-build-validation.js";

const readBuiltPagesBuildInfo = vi.fn(async (): Promise<PagesBuildInfo | undefined> => undefined);
const printBuildReport = vi.fn(async () => {});

vi.mock("../packages/vinext/src/build/run-prerender.js", () => ({
  runPrerender: async () => null,
  readBuiltPagesBuildInfo: () => readBuiltPagesBuildInfo(),
}));

vi.mock("../packages/vinext/src/build/prerender-paths.js", () => ({
  emitPrerenderPathManifest: async () => null,
}));

vi.mock("../packages/vinext/src/build/report.js", () => ({
  printBuildReport: (...args: unknown[]) => printBuildReport(...(args as [])),
}));

const { createBuildLifecyclePlugins } = await import("../packages/vinext/src/build/lifecycle.js");

const none: PagesPageExports = {
  getInitialProps: false,
  getStaticProps: false,
  getStaticPaths: false,
  getServerSideProps: false,
};

function info(pages: Record<string, Partial<PagesPageExports>>): PagesBuildInfo {
  return {
    customAppGetInitialProps: false,
    nonStaticErrorPage: false,
    pages: Object.fromEntries(
      Object.entries(pages).map(([pattern, exports]) => [pattern, { ...none, ...exports }]),
    ),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Next.js's page build messages", () => {
  it("are Next.js 16.4.6's lib/constants.ts text", () => {
    expect(SSG_GET_INITIAL_PROPS_CONFLICT).toBe(
      "You can not use getInitialProps with getStaticProps. To use SSG, please remove your getInitialProps",
    );
    expect(SERVER_PROPS_GET_INIT_PROPS_CONFLICT).toBe(
      "You can not use getInitialProps with getServerSideProps. Please remove getInitialProps.",
    );
    expect(SERVER_PROPS_SSG_CONFLICT).toBe(
      "You can not use getStaticProps or getStaticPaths with getServerSideProps. To use SSG, please remove getServerSideProps",
    );
    expect(STATIC_STATUS_PAGE_GET_INITIAL_PROPS_ERROR).toBe(
      "can not have getInitialProps/getServerSideProps, https://nextjs.org/docs/messages/404-get-initial-props",
    );
    expect(SERVER_PROPS_EXPORT_ERROR).toBe(
      "pages with `getServerSideProps` can not be exported. See more info here: https://nextjs.org/docs/messages/gssp-export",
    );
  });
});

describe("assertPagesBuildInfoValid", () => {
  it.each([
    [{ getInitialProps: true, getStaticProps: true }, SSG_GET_INITIAL_PROPS_CONFLICT],
    [{ getInitialProps: true, getServerSideProps: true }, SERVER_PROPS_GET_INIT_PROPS_CONFLICT],
    [{ getStaticProps: true, getServerSideProps: true }, SERVER_PROPS_SSG_CONFLICT],
  ])(
    "logs the conflict and fails collecting the page's data (%o)",
    (exports, conflict) => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      expect(() => assertPagesBuildInfoValid(info({ "/": {}, "/posts/:id": exports }))).toThrow(
        new Error("Failed to collect page data for /posts/[id]"),
      );
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0]?.[0]).toEqual(new Error(conflict));
    },
  );

  it("checks getInitialProps with getStaticProps before the 404 rule", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() =>
      assertPagesBuildInfoValid(info({ "/404": { getInitialProps: true, getStaticProps: true } })),
    ).toThrow(new Error("Failed to collect page data for /404"));
  });

  it.each([{ getInitialProps: true }, { getServerSideProps: true }])(
    "fails a pages/404 that isn't static and has no getStaticProps (%o)",
    (exports) => {
      expect(() => assertPagesBuildInfoValid(info({ "/": {}, "/404": exports }))).toThrow(
        new Error(
          "`pages/404` can not have getInitialProps/getServerSideProps, https://nextjs.org/docs/messages/404-get-initial-props",
        ),
      );
    },
  );

  it("fails a pages/500 that isn't static and has no getStaticProps", () => {
    expect(() => assertPagesBuildInfoValid(info({ "/500": { getInitialProps: true } }))).toThrow(
      new Error(
        "`pages/500` can not have getInitialProps/getServerSideProps, https://nextjs.org/docs/messages/404-get-initial-props",
      ),
    );
  });

  it("accepts a static or getStaticProps 404 and 500, and request-time pages elsewhere", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() =>
      assertPagesBuildInfoValid(
        info({
          "/": { getInitialProps: true },
          "/ssr": { getServerSideProps: true },
          "/ssg/:slug": { getStaticProps: true, getStaticPaths: true },
          "/404": {},
          "/500": { getStaticProps: true },
        }),
      ),
    ).not.toThrow();
    expect(error).not.toHaveBeenCalled();
  });

  it("leaves `_app`, `_document` and `_error` alone, as Next.js collects no page data for them", () => {
    expect(() =>
      assertPagesBuildInfoValid(
        info({
          "/_app": { getInitialProps: true, getStaticProps: true },
          "/_document": { getInitialProps: true, getServerSideProps: true },
          "/_error": { getInitialProps: true, getServerSideProps: true },
        }),
      ),
    ).not.toThrow();
  });
});

describe("a build without a prerender", () => {
  function finalize(): Promise<void> {
    const builder = { environments: {} } as unknown as ViteBuilder;
    const context = {
      root: process.cwd(),
      nextConfig: {},
      hasPagesDir: true,
    } as unknown as BuildLifecycleContext;
    const plugins = createBuildLifecyclePlugins({
      createContext: () => context,
      isEnabled: () => true,
      shouldPrepare: () => false,
      shouldBuildPlainPages: () => false,
    });
    const finalizePlugin = plugins.find(
      (plugin) => plugin.name === "vinext:build-lifecycle-finalize",
    )?.buildApp as { handler: (builder: ViteBuilder) => Promise<void> };
    return finalizePlugin.handler(builder);
  }

  it("fails on the page errors of the built modules it reads", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    readBuiltPagesBuildInfo.mockResolvedValueOnce(info({ "/404": { getInitialProps: true } }));
    printBuildReport.mockClear();
    await expect(finalize()).rejects.toThrow(
      "`pages/404` can not have getInitialProps/getServerSideProps, https://nextjs.org/docs/messages/404-get-initial-props",
    );
    expect(printBuildReport).not.toHaveBeenCalled();
  });

  it("reports the pages when the built modules are valid", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    readBuiltPagesBuildInfo.mockResolvedValueOnce(info({ "/": {}, "/404": {} }));
    printBuildReport.mockClear();
    await finalize();
    expect(printBuildReport).toHaveBeenCalledTimes(1);
  });
});
