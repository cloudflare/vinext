// What Next.js's build reads off the loaded `_app` and `_error` modules
// (build/utils.ts:1211-1242 `hasCustomGetInitialProps`, called from
// build/index.ts:2377-2387, 2422-2429 and 2922-2924), read the same way from
// the modules the built Pages server loaded.
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";
import App from "../packages/vinext/src/shims/app.js";
import ErrorComponent from "../packages/vinext/src/shims/error.js";
import {
  hasCustomGetInitialProps,
  parsePagesBuildInfo,
  resolvePagesBuildInfo,
} from "../packages/vinext/src/server/pages-build-info.js";
import { handleAppPrerenderEndpoint } from "../packages/vinext/src/server/app-prerender-endpoints.js";
import { VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH } from "../packages/vinext/src/server/headers.js";
import { readBuiltPagesBuildInfo } from "../packages/vinext/src/build/run-prerender.js";
import { definesOwnGetInitialProps, printBuildReport } from "../packages/vinext/src/build/report.js";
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
    expect(resolvePagesBuildInfo({ appComponent: null, customErrorModule: null })).toEqual({
      customAppGetInitialProps: false,
      nonStaticErrorPage: false,
    });
  });

  it("reads the custom _app's own getInitialProps", () => {
    const MyApp = () => null;
    MyApp.getInitialProps = async () => ({ pageProps: {} });
    expect(resolvePagesBuildInfo({ appComponent: MyApp, customErrorModule: null })).toEqual({
      customAppGetInitialProps: true,
      nonStaticErrorPage: false,
    });
  });

  it("marks an _error with its own getInitialProps, or getServerSideProps, non-static", () => {
    const OwnError = () => null;
    OwnError.getInitialProps = () => ({ statusCode: 404 });

    expect(
      resolvePagesBuildInfo({ appComponent: null, customErrorModule: { default: OwnError } })
        .nonStaticErrorPage,
    ).toBe(true);
    expect(
      resolvePagesBuildInfo({
        appComponent: null,
        customErrorModule: { default: Page, getServerSideProps: async () => ({ props: {} }) },
      }).nonStaticErrorPage,
    ).toBe(true);
    // One that re-exports next/error has none of its own.
    expect(
      resolvePagesBuildInfo({ appComponent: null, customErrorModule: { default: ErrorComponent } })
        .nonStaticErrorPage,
    ).toBe(false);
    expect(
      resolvePagesBuildInfo({ appComponent: null, customErrorModule: { default: Page } })
        .nonStaticErrorPage,
    ).toBe(false);
  });
});

describe("parsePagesBuildInfo", () => {
  it("accepts the endpoint's answer and nothing else", () => {
    const info = { customAppGetInitialProps: true, nonStaticErrorPage: false };
    expect(parsePagesBuildInfo(info)).toEqual(info);
    expect(parsePagesBuildInfo({ customAppGetInitialProps: true })).toBeNull();
    expect(parsePagesBuildInfo({ ...info, nonStaticErrorPage: "false" })).toBeNull();
    expect(parsePagesBuildInfo({ error: "boom" })).toBeNull();
    expect(parsePagesBuildInfo(null)).toBeNull();
  });
});

describe("the pages-build-info prerender endpoint", () => {
  const request = new Request(`http://localhost${VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH}`);
  const info = { customAppGetInitialProps: true, nonStaticErrorPage: false };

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

describe("an _app and _error imported through a tsconfig path alias", () => {
  it("are read off the built modules, as Next.js reads them", async () => {
    const pagesBundlePath = await buildPagesFixture(ALIAS_FIXTURE);
    try {
      // The source reader follows relative imports only, so it can't see the
      // getInitialProps the aliased modules define.
      expect(definesOwnGetInitialProps(path.join(ALIAS_FIXTURE, "pages/_app.tsx"))).toBe(false);
      expect(definesOwnGetInitialProps(path.join(ALIAS_FIXTURE, "pages/_error.tsx"))).toBe(false);

      const pagesBuildInfo = await readBuiltPagesBuildInfo({
        root: ALIAS_FIXTURE,
        pagesBundlePath,
      });
      expect(pagesBuildInfo).toEqual({
        customAppGetInitialProps: true,
        nonStaticErrorPage: true,
      });

      // The report then lists every page without getStaticProps dynamic and
      // prints Next.js's opt-out warning.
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
      expect(lines).toContain("└ ƒ /404");
      expect(warnings[0]).toContain(
        "You have opted-out of Automatic Static Optimization due to `getInitialProps` in `pages/_app`.",
      );

      // Without the build's secret the server refuses, and the report falls
      // back to the source with a warning rather than failing the build.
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
