import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import { createBuilder, createServer, build, type Plugin, type ViteDevServer } from "vite-plus";
import {
  createServer as createHttpServer,
  get as httpGet,
  request as httpRequest,
  type IncomingHttpHeaders,
} from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { toSlash } from "pathslash";
import zlib from "node:zlib";
import vinext from "../packages/vinext/src/index.js";
import { createModuleDependencyCache } from "../packages/vinext/src/build/module-dependency-cache.js";
import {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_PRODUCTION_BUILD,
} from "../packages/vinext/src/shims/constants.js";
import {
  PAGES_FIXTURE_DIR,
  buildPagesFixture,
  EXTERNAL_REWRITE_HEADER_CASES,
  EXTERNAL_REWRITE_PATHS,
  expectRepeatedSlashRedirects,
  requestExternalRewriteHeaders,
  requestExternalRewriteWithConnectionTokens,
  serverDefinesWithBuildValues,
  sourceVinextWorkerDeps,
  startFixtureServer,
  testCacheDir,
} from "./helpers.js";
import { symlinkDir } from "./symlink-dir.js";
import { registerFrameworkTracingIntegration } from "../packages/vinext/src/server/tracer.js";
import type { ResolvedFrameworkSpanDescriptor } from "../packages/vinext/src/server/framework-tracer.js";
import { SSR_MANIFEST_SHARED_CHUNKS_KEY } from "../packages/vinext/src/utils/manifest-paths.js";

let captureFrameworkSpans = false;
const capturedFrameworkSpans: ResolvedFrameworkSpanDescriptor[] = [];
registerFrameworkTracingIntegration({
  id: "pages-router-test",
  enterSpan(descriptor, callback) {
    if (captureFrameworkSpans) capturedFrameworkSpans.push(descriptor);
    return callback({ setAttribute() {} });
  },
});

const FIXTURE_DIR = PAGES_FIXTURE_DIR;
const PAGES_APP_COMPONENT = `export default function App({ Component, pageProps }) {
  return <Component {...pageProps} />;
}
`;

type ClientBuildManifestEntry = {
  file?: string;
  name?: string;
  isEntry?: boolean;
  css?: string[];
  assets?: string[];
};

function getBuildBundlerOptions(result: any) {
  return result.build?.rolldownOptions;
}

/**
 * Fixture: a Pages Router app with both `pages/index.tsx` (static) and
 * `pages/[id].tsx` (dynamic root catch). Models the
 * `test/e2e/middleware-trailing-slash` Next.js fixture: a static `ssr-page`
 * route, a `[id]` dynamic root, plus next.config.js afterFiles rewrites
 * (`/rewrite-1` → `/ssr-page?from=config`) and a middleware that rewrites
 * `/rewrite-me` to `/`. After any rewrite the rewrite target must go
 * through full route resolution — static routes must beat the `[id]`
 * dynamic root.
 */
function writeMiddlewareRewritePriorityFixture(rootDir: string): void {
  fs.mkdirSync(path.join(rootDir, "pages"), { recursive: true });
  const nmLink = path.join(rootDir, "node_modules");
  if (!fs.existsSync(nmLink)) {
    fs.symlinkSync(path.join(process.cwd(), "node_modules"), nmLink);
  }
  fs.writeFileSync(path.join(rootDir, "pages", "_app.tsx"), PAGES_APP_COMPONENT);
  fs.writeFileSync(
    path.join(rootDir, "pages", "index.tsx"),
    `export default function Home() {
  return <p id="home">Hello World</p>;
}
`,
  );
  fs.writeFileSync(
    path.join(rootDir, "pages", "[id].tsx"),
    `export const getServerSideProps = ({ params, query }) => ({
  props: { id: params.id ?? null, q: query.id ?? null },
});
export default function Dynamic({ id, q }: { id: string | null; q: string | null }) {
  return (
    <div>
      <p id="dynamic">Dynamic route</p>
      <p id="id">{id}</p>
      <p id="q">{q}</p>
    </div>
  );
}
`,
  );
  fs.writeFileSync(
    path.join(rootDir, "pages", "about.tsx"),
    `export default function About() {
  return <p id="about">About Page</p>;
}
`,
  );
  fs.writeFileSync(
    path.join(rootDir, "pages", "ssr-page.tsx"),
    `export const getServerSideProps = ({ query }) => ({
  props: { from: query.from ?? null },
});
export default function SsrPage({ from }: { from: string | null }) {
  return (
    <div>
      <p id="ssr">Hello World</p>
      <p id="from">{from ?? ""}</p>
    </div>
  );
}
`,
  );
  fs.writeFileSync(
    path.join(rootDir, "next.config.js"),
    `module.exports = {
  trailingSlash: true,
  rewrites() {
    return [
      { source: "/rewrite-1", destination: "/ssr-page?from=config" },
    ];
  },
};
`,
  );
  fs.writeFileSync(
    path.join(rootDir, "middleware.ts"),
    `import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

export default function middleware(request: NextRequest) {
  const url = new URL(request.url);
  if (url.pathname === "/rewrite-me" || url.pathname === "/rewrite-me/") {
    return NextResponse.rewrite(new URL("/", request.url));
  }
  if (url.pathname === "/rewrite-to-about" || url.pathname === "/rewrite-to-about/") {
    return NextResponse.rewrite(new URL("/about", request.url));
  }
  return NextResponse.next();
}
`,
  );
}

type PagesAppGlobalCssFixture = {
  appPath: string;
  pagePath: string;
  isrPagePath: string;
  errorPagePath: string;
  devStylesheetHrefs: string[];
  isrDevStylesheetHrefs: string[];
  errorDevStylesheetHrefs: string[];
  appManifestAssets: string[];
  pageManifestAssets: string[];
  isrManifestAssets: string[];
  errorManifestAssets: string[];
  cssMarkers: string[];
};

function getHtmlAttr(tag: string, attrName: string): string | null {
  const match = tag.match(new RegExp(`\\s${attrName}=(["'])(.*?)\\1`, "i"));
  return match?.[2] ?? null;
}

function getStylesheetHrefs(html: string): string[] {
  return Array.from(html.matchAll(/<link\b[^>]*>/gi), (match) => match[0])
    .filter((tag) => getHtmlAttr(tag, "rel") === "stylesheet")
    .map((tag) => getHtmlAttr(tag, "href"))
    .filter((href): href is string => href !== null);
}

// Vite escapes `&` in attribute values, so decode the src like a browser would.
function getHtmlProxyScriptPath(html: string): string | undefined {
  return html
    .match(/<script type="module" src="([^"]*html-proxy[^"]*)"/)?.[1]
    ?.replaceAll("&amp;", "&");
}

function writePagesAppGlobalCssFixture(rootDir: string): PagesAppGlobalCssFixture {
  const pagesDir = path.join(rootDir, "pages");
  const libDir = path.join(rootDir, "lib");
  const stylesDir = path.join(rootDir, "styles");
  fs.mkdirSync(pagesDir, { recursive: true });
  fs.mkdirSync(libDir, { recursive: true });
  fs.mkdirSync(stylesDir, { recursive: true });

  const nmLink = path.join(rootDir, "node_modules");
  if (!fs.existsSync(nmLink)) {
    fs.symlinkSync(path.join(process.cwd(), "node_modules"), nmLink);
  }

  fs.writeFileSync(
    path.join(rootDir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          baseUrl: ".",
          jsx: "react-jsx",
          paths: { "@/*": ["./*"] },
        },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(stylesDir, "global style.css"),
    ".global-css-pages-text { border-top-width: 13px; }\n",
  );
  fs.writeFileSync(path.join(stylesDir, "app.module.css"), ".moduleText { padding-left: 17px; }\n");
  fs.writeFileSync(
    path.join(stylesDir, "transitive.module.css"),
    ".transitiveText { margin-top: 19px; }\n",
  );
  fs.writeFileSync(path.join(stylesDir, "page.module.css"), ".pageText { margin-left: 29px; }\n");
  fs.writeFileSync(
    path.join(stylesDir, "side-effect.module.css"),
    ".sideEffectText { margin-bottom: 37px; }\n",
  );
  fs.writeFileSync(
    path.join(stylesDir, "type-only.module.css"),
    ".typeOnlyText { margin-right: 31px; }\n",
  );
  fs.writeFileSync(
    path.join(stylesDir, "query.css"),
    ".query-css-import { border-bottom-width: 23px; }\n",
  );
  fs.writeFileSync(
    path.join(stylesDir, "isr.module.css"),
    ".isrText { border-bottom-width: 41px; }\n",
  );
  fs.writeFileSync(
    path.join(stylesDir, "error.module.css"),
    ".errorText { border-bottom-width: 43px; }\n",
  );
  fs.writeFileSync(
    path.join(libDir, "transitive.ts"),
    'import transitiveStyles from "../styles/transitive.module.css";\n' +
      "export const transitiveClassName = transitiveStyles.transitiveText;\n",
  );
  fs.writeFileSync(
    path.join(libDir, "reexport.ts"),
    'export { transitiveClassName } from "./transitive";\n',
  );
  // A Pages-only app may import global CSS only from pages/_app (Next.js
  // css-global error), so the page's side-effect module uses a CSS Module.
  fs.writeFileSync(
    path.join(libDir, "side-effect.ts"),
    'import sideEffectStyles from "../styles/side-effect.module.css";\n' +
      'if (typeof document !== "undefined") {\n' +
      "  document.documentElement.classList.add(sideEffectStyles.sideEffectText);\n" +
      "}\n",
  );
  fs.writeFileSync(
    path.join(libDir, "type-only.ts"),
    'import "../styles/type-only.module.css";\n' +
      "export type TypeOnlyTheme = { name: string };\n",
  );

  const appPath = path.join(pagesDir, "_app.tsx");
  fs.writeFileSync(
    appPath,
    'import "@/styles/global style.css";\n' +
      'import moduleStyles from "@/styles/app.module.css";\n' +
      'import { transitiveClassName } from "@/lib/reexport";\n' +
      'import "@/styles/query.css?raw";\n' +
      'export { type TypeOnlyTheme } from "@/lib/type-only";\n' +
      "export default function App({ Component, pageProps }: any) {\n" +
      "  return <div className={`${moduleStyles.moduleText} ${transitiveClassName}`}><Component {...pageProps} /></div>;\n" +
      "}\n",
  );
  const pagePath = path.join(pagesDir, "index.tsx");
  fs.writeFileSync(
    pagePath,
    'import Head from "next/head";\n' +
      'import pageStyles from "@/styles/page.module.css";\n' +
      'export {} from "@/lib/side-effect";\n' +
      'import type {} from "@/lib/type-only";\n' +
      "export default function Home() {\n" +
      "  return <>\n" +
      '    <Head><style>{".global-css-pages-text { border-top-width: 0px; }"}</style></Head>\n' +
      "    <div className={`global-css-pages-text ${pageStyles.pageText}`}>Global CSS Pages Test</div>\n" +
      "  </>;\n" +
      "}\n",
  );
  const isrPagePath = path.join(pagesDir, "isr.tsx");
  fs.writeFileSync(
    isrPagePath,
    'import isrStyles from "@/styles/isr.module.css";\n' +
      "export function getStaticProps() { return { props: {}, revalidate: 60 }; }\n" +
      "export default function IsrPage() {\n" +
      "  return <div className={isrStyles.isrText}>Global CSS ISR Test</div>;\n" +
      "}\n",
  );
  const errorPagePath = path.join(pagesDir, "404.tsx");
  fs.writeFileSync(
    errorPagePath,
    'import errorStyles from "@/styles/error.module.css";\n' +
      "export default function Custom404() {\n" +
      "  return <div className={errorStyles.errorText}>Global CSS Error Test</div>;\n" +
      "}\n",
  );

  return {
    appPath: appPath.split(path.sep).join("/"),
    pagePath: pagePath.split(path.sep).join("/"),
    isrPagePath: isrPagePath.split(path.sep).join("/"),
    errorPagePath: errorPagePath.split(path.sep).join("/"),
    devStylesheetHrefs: [
      "/styles/global%20style.css",
      "/styles/app.module.css",
      "/styles/transitive.module.css",
      "/styles/page.module.css",
      "/styles/side-effect.module.css",
    ],
    isrDevStylesheetHrefs: [
      "/styles/global%20style.css",
      "/styles/app.module.css",
      "/styles/transitive.module.css",
      "/styles/isr.module.css",
    ],
    errorDevStylesheetHrefs: [
      "/styles/global%20style.css",
      "/styles/app.module.css",
      "/styles/transitive.module.css",
      "/styles/error.module.css",
    ],
    appManifestAssets: [
      "styles/global style.css",
      "styles/app.module.css",
      "styles/transitive.module.css",
    ],
    pageManifestAssets: ["styles/page.module.css", "styles/side-effect.module.css"],
    isrManifestAssets: ["styles/isr.module.css"],
    errorManifestAssets: ["styles/error.module.css"],
    cssMarkers: [
      "border-top-width: 13px",
      "padding-left: 17px",
      "margin-top: 19px",
      "margin-left: 29px",
      "margin-bottom: 37px",
    ],
  };
}

function writeEncodedSlashPagesFixture(rootDir: string): void {
  fs.mkdirSync(path.join(rootDir, "pages", "a"), { recursive: true });
  const nmLink = path.join(rootDir, "node_modules");
  if (!fs.existsSync(nmLink)) {
    fs.symlinkSync(path.join(process.cwd(), "node_modules"), nmLink);
  }
  fs.writeFileSync(path.join(rootDir, "pages", "_app.tsx"), PAGES_APP_COMPONENT);
  fs.writeFileSync(
    path.join(rootDir, "pages", "a", "b.tsx"),
    "export default function Page() { return <div>nested pages route</div>; }\n",
  );
  fs.writeFileSync(
    path.join(rootDir, "middleware.ts"),
    `import { NextResponse, type NextRequest } from "next/server";

export const config = { matcher: "/a/b" };
export default function middleware(request: NextRequest) {
  if (request.nextUrl.pathname === "/a%2Fb") {
    const response = NextResponse.next();
    response.headers.set("x-encoded-slash-matcher", "matched");
    return response;
  }
  return new Response("nested blocked", { status: 418 });
}
`,
  );
}

/**
 * Fixture: a root-level optional catch-all page `pages/[[...markdownPath]].js`
 * whose getStaticPaths emits an empty-params entry (`{ markdownPath: [] }`) for
 * the homepage plus one concrete path. Models the react.dev shape where nearly
 * everything is served from `src/pages/[[...markdownPath]].js` and the homepage
 * is the empty-params root. Under Next.js this serves `/` with empty params.
 */
function writeOptionalCatchAllRootFixture(rootDir: string): void {
  fs.mkdirSync(path.join(rootDir, "pages"), { recursive: true });
  const nmLink = path.join(rootDir, "node_modules");
  if (!fs.existsSync(nmLink)) {
    fs.symlinkSync(path.join(process.cwd(), "node_modules"), nmLink);
  }
  fs.writeFileSync(
    path.join(rootDir, "next.config.js"),
    `module.exports = { generateBuildId: () => "test-build-id" };\n`,
  );
  fs.writeFileSync(path.join(rootDir, "pages", "_app.js"), PAGES_APP_COMPONENT);
  fs.writeFileSync(
    path.join(rootDir, "pages", "[[...markdownPath]].js"),
    `export default function MarkdownPage({ markdownPath }) {
  return <main><p id="content">Path: [{(markdownPath || []).join("/")}]</p></main>;
}

export async function getStaticPaths() {
  return {
    paths: [{ params: { markdownPath: [] } }, { params: { markdownPath: ["learn"] } }],
    fallback: false,
  };
}

export async function getStaticProps({ params }) {
  return { props: { markdownPath: params.markdownPath ?? [] } };
}
`,
  );
}

function writeGsspAppInitialPropsContextFixture(rootDir: string): void {
  fs.mkdirSync(path.join(rootDir, "pages", "blog", "[post]"), { recursive: true });
  fs.mkdirSync(path.join(rootDir, "pages", "rewrite-target"), { recursive: true });
  const nmLink = path.join(rootDir, "node_modules");
  if (!fs.existsSync(nmLink)) {
    fs.symlinkSync(path.join(process.cwd(), "node_modules"), nmLink);
  }
  fs.writeFileSync(
    path.join(rootDir, "next.config.js"),
    `module.exports = {
  generateBuildId: () => "test-build-id",
  async rewrites() {
    return [
      { source: "/blog-post-1", destination: "/blog/post-1" },
      { source: "/blog-post-2", destination: "/blog/post-2?hello=world" },
      { source: "/blog-:param", destination: "/blog/post-3" },
      { source: "/rewrite-source/:path+", destination: "/rewrite-target" },
    ];
  },
};
`,
  );
  fs.writeFileSync(
    path.join(rootDir, "pages", "_app.jsx"),
    `import App from "next/app";

class MyApp extends App {
  static async getInitialProps(ctx) {
    const { req, query, pathname, asPath } = ctx.ctx;
    const routeTag = ctx.router.route.replaceAll("/", "_");
    let pageProps = {};

    if (ctx.Component.getInitialProps) {
      pageProps = await ctx.Component.getInitialProps(ctx.ctx);
    }

    return {
      appProps: {
        url: (req || {}).url,
        query,
        pathname,
        asPath,
        route: ctx.router.route,
        routeTag,
      },
      pageProps,
    };
  }

  render() {
    const { Component, pageProps, appProps, router } = this.props;
    return <Component {...pageProps} appProps={appProps} appRouter={router} />;
  }
}

export default MyApp;
`,
  );
  fs.writeFileSync(
    path.join(rootDir, "pages", "blog", "[post]", "index.jsx"),
    `import { useRouter } from "next/router";

export async function getServerSideProps({ params, resolvedUrl }) {
  return {
    props: {
      params,
      resolvedUrl,
      post: params.post,
    },
  };
}

export default function BlogPost({ post, params, appProps, appRouter, resolvedUrl }) {
  const router = useRouter();

  return (
    <>
      <p>Post: {post}</p>
      <div id="params">{JSON.stringify(params)}</div>
      <div id="query">{JSON.stringify(router.query)}</div>
      <div id="app-query">{JSON.stringify(appProps.query)}</div>
      <div id="app-url">{appProps.url}</div>
      <div id="app-router-pathname">{appRouter.pathname}</div>
      <div id="app-router-route">{appProps.route}</div>
      <div id="app-router-route-tag">{appProps.routeTag}</div>
      <div id="resolved-url">{resolvedUrl}</div>
      <div id="as-path">{router.asPath}</div>
    </>
  );
}
`,
  );
  fs.writeFileSync(
    path.join(rootDir, "pages", "something.jsx"),
    `import { useRouter } from "next/router";

export async function getServerSideProps({ params, query, resolvedUrl }) {
  return {
    props: {
      resolvedUrl,
      world: "world",
      query: query || {},
      params: params || {},
    },
  };
}

export default function Something({ world, params, query, appProps, resolvedUrl }) {
  const router = useRouter();

  return (
    <>
      <p>hello: {world}</p>
      <div id="params">{JSON.stringify(params)}</div>
      <div id="initial-query">{JSON.stringify(query)}</div>
      <div id="query">{JSON.stringify(router.query)}</div>
      <div id="app-query">{JSON.stringify(appProps.query)}</div>
      <div id="app-url">{appProps.url}</div>
      <div id="resolved-url">{resolvedUrl}</div>
      <div id="as-path">{router.asPath}</div>
    </>
  );
}
`,
  );
  fs.writeFileSync(
    path.join(rootDir, "pages", "rewrite-target", "index.jsx"),
    `import { useRouter } from "next/router";

export async function getServerSideProps({ req }) {
  return { props: { url: req.url } };
}

export default function RewriteTarget({ url }) {
  const router = useRouter();

  return (
    <>
      <h1>rewrite-target</h1>
      <p id="as-path">{router.asPath}</p>
      <p id="req-url">{url}</p>
    </>
  );
}
`,
  );
}

async function buildPagesFixtureToOutDir(rootDir: string, outDir: string): Promise<void> {
  await build({
    root: rootDir,
    configFile: false,
    plugins: [vinext({ disableAppRouter: true })],
    logLevel: "silent",
    build: {
      outDir: path.join(outDir, "server"),
      ssr: "virtual:vinext-server-entry",
      rolldownOptions: { output: { entryFileNames: "entry.js" } },
    },
  });

  await build({
    root: rootDir,
    configFile: false,
    plugins: [vinext({ disableAppRouter: true })],
    logLevel: "silent",
    build: {
      outDir: path.join(outDir, "client"),
      manifest: true,
      ssrManifest: true,
      rolldownOptions: { input: "virtual:vinext-client-entry" },
    },
  });
}

/**
 * Build a Pages fixture from its current source into a fresh temporary
 * directory, so a suite never serves a bundle an earlier run left behind.
 * The caller removes the returned directory when it is done.
 */
async function buildPagesFixtureToFreshOutDir(rootDir: string, prefix: string): Promise<string> {
  const outDir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  // The server bundle keeps its dependencies external: resolve them from the
  // repository's node_modules, as they would from <fixture>/dist.
  await fsp.symlink(
    path.resolve(import.meta.dirname, "../node_modules"),
    path.join(outDir, "node_modules"),
    "junction",
  );
  await buildPagesFixtureToOutDir(rootDir, outDir);
  return outDir;
}

function unwrapStartedProdServer(
  result: import("node:http").Server | { server: import("node:http").Server },
): import("node:http").Server {
  return "server" in result ? result.server : result;
}

type CapturedStreamResponse = {
  body: Buffer;
  headers: IncomingHttpHeaders;
  statusCode: number;
  firstChunkMs: number;
  endMs: number;
  snapshot: Buffer;
  rawBody: Buffer;
  rawSnapshot: Buffer;
};

function createResponseDecoder(
  contentEncoding: string | string[] | undefined,
): zlib.BrotliDecompress | zlib.Gunzip | zlib.Inflate | null {
  const encoding = Array.isArray(contentEncoding) ? contentEncoding[0] : contentEncoding;
  switch (encoding) {
    case undefined:
      return null;
    case "br":
      return zlib.createBrotliDecompress();
    case "gzip":
      return zlib.createGunzip();
    case "deflate":
      return zlib.createInflate();
    default:
      return null;
  }
}

async function captureStreamedResponse(
  url: string,
  options: { headers?: Record<string, string>; snapshotDelayMs?: number } = {},
): Promise<CapturedStreamResponse> {
  const { headers = {}, snapshotDelayMs = 120 } = options;

  return await new Promise<CapturedStreamResponse>((resolve, reject) => {
    const startedAt = Date.now();
    const req = httpRequest(url, { headers }, (res) => {
      const rawChunks: Buffer[] = [];
      const decodedChunks: Buffer[] = [];
      let firstChunkMs = -1;
      let snapshot = Buffer.alloc(0);
      let rawSnapshot = Buffer.alloc(0);
      let snapshotCaptured = false;
      let snapshotTimer: ReturnType<typeof setTimeout> | undefined;
      const decoder = createResponseDecoder(res.headers["content-encoding"]);

      const captureSnapshot = () => {
        if (snapshotCaptured) return;
        snapshotCaptured = true;
        rawSnapshot = Buffer.concat(rawChunks);
        snapshot = Buffer.concat(decodedChunks);
      };

      const observeDecodedChunk = (chunk: Buffer) => {
        decodedChunks.push(Buffer.from(chunk));
        if (firstChunkMs !== -1) return;
        firstChunkMs = Date.now() - startedAt;
        snapshotTimer = setTimeout(captureSnapshot, snapshotDelayMs);
      };

      res.on("data", (chunk: Buffer) => {
        const rawChunk = Buffer.from(chunk);
        rawChunks.push(rawChunk);
        if (decoder) {
          decoder.write(rawChunk);
        } else {
          observeDecodedChunk(rawChunk);
        }
      });

      res.on("error", reject);

      if (decoder) {
        decoder.on("data", (chunk: Buffer) => {
          observeDecodedChunk(Buffer.from(chunk));
        });
        decoder.on("error", reject);
      }

      const finishResponse = async () => {
        try {
          if (decoder) {
            decoder.end();
            await new Promise<void>((resolveDecoder, rejectDecoder) => {
              decoder.once("end", () => resolveDecoder());
              decoder.once("error", rejectDecoder);
            });
          }
          if (snapshotTimer) clearTimeout(snapshotTimer);
          captureSnapshot();
          resolve({
            body: Buffer.concat(decodedChunks),
            headers: res.headers,
            statusCode: res.statusCode ?? 0,
            firstChunkMs,
            endMs: Date.now() - startedAt,
            snapshot,
            rawBody: Buffer.concat(rawChunks),
            rawSnapshot,
          });
        } catch (error) {
          reject(error);
        }
      };

      res.on("end", () => {
        void finishResponse();
      });
    });

    req.on("error", reject);
    req.end();
  });
}

function findBuildManifestEntries(
  buildManifest: Record<string, ClientBuildManifestEntry>,
  moduleId: string,
): Array<[string, ClientBuildManifestEntry]> {
  return Object.entries(buildManifest).filter(
    ([key]) => key === moduleId || key.endsWith(`/${moduleId}`),
  );
}

describe("Pages Router integration", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR));
  });

  afterAll(async () => {
    await server?.close();
  });

  // Next.js 308s any raw path containing a backslash or a repeated slash to
  // the collapsed path (base-server.ts / resolve-routes.ts).
  it("redirects repeated slashes and backslashes like Next.js", async () => {
    await expectRepeatedSlashRedirects(baseUrl, { dev: true });
  });

  it("never turns a same-origin double-slash middleware redirect protocol-relative", async () => {
    const res = await fetch(`${baseUrl}/mw-redirect-double-slash`, { redirect: "manual" });
    expect(res.status).toBe(307);
    // The trailingSlash: false rule strips the redirect target to the root;
    // it is never relativized to a protocol-relative `//`.
    expect(res.headers.get("location")).toBe("/");
  });

  // Next.js never caches fetches in Pages Router renders (they have no
  // workStore, see server/lib/patch-fetch.ts); vinext does, so a preview
  // render must at least skip the published entry and not replace it.
  it("bypasses the fetch cache in preview renders", async () => {
    let upstreamCalls = 0;
    const upstream = createHttpServer((_req, res) => {
      upstreamCalls++;
      res.end(`token-${upstreamCalls}`);
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));

    try {
      const { port } = upstream.address() as AddressInfo;
      const upstreamUrl = `http://127.0.0.1:${port}/data?run=${Date.now()}`;
      const enabled = await fetch(`${baseUrl}/api/encoded-isr-preview`);
      const cookie = enabled.headers
        .getSetCookie()
        .map((value) => value.split(";", 1)[0])
        .join("; ");
      expect(cookie).toContain("__next_preview_data=");
      const readToken = async (headers?: HeadersInit) => {
        const response = await fetch(
          `${baseUrl}/preview-fetch-cache?upstream=${encodeURIComponent(upstreamUrl)}`,
          { headers },
        );
        expect(response.status).toBe(200);
        return (await response.text()).match(/id="token">([^<]*)</)?.[1];
      };

      expect(await readToken()).toBe("token-1");
      expect(await readToken()).toBe("token-1");
      expect(await readToken({ cookie })).toBe("token-2");
      expect(await readToken({ cookie })).toBe("token-3");
      expect(await readToken()).toBe("token-1");
      expect(upstreamCalls).toBe(3);
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("renders the index page with correct HTML", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");

    const html = await res.text();
    expect(html).toContain("Hello, vinext!");
    expect(html).toContain("This is a Pages Router app running on Vite.");
    expect(html).toContain("Go to About");
  });

  // Next.js always sends `text/html; charset=utf-8` for SSR HTML. Without the
  // explicit charset (and without an early <meta charset>), Chromium falls
  // back to windows-1252 and renders non-ASCII content as mojibake, which then
  // surfaces as a hydration mismatch.
  it("serves HTML with an explicit utf-8 charset in the Content-Type", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  it("serves getServerSideProps HTML with an explicit utf-8 charset", async () => {
    const res = await fetch(`${baseUrl}/gssp-dedup-test`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  it("sets optimizeDeps.entries for pages and instrumentation hooks so deps are discovered at startup", () => {
    const entries = server.config.optimizeDeps?.entries;

    expect(entries).toBeDefined();
    expect(Array.isArray(entries)).toBe(true);

    // `ts` is a page extension here, so `.ts` leaves skip declaration files.
    expect(entries).toEqual(
      expect.arrayContaining(["pages/**/*.{tsx,jsx,js}", "pages/**/!(.*|*.d).ts"]),
    );
    const glob = (entries as string[]).join(",");
    expect(glob).toContain("instrumentation.ts");
    expect(glob).toContain("instrumentation-client.ts");
  });

  it("handles bundled Pages SSR CommonJS without enabling dependency discovery", () => {
    const optimizeDeps = server.config.environments.ssr?.optimizeDeps;
    const exclude = optimizeDeps?.exclude ?? [];

    expect(optimizeDeps?.noDiscovery).not.toBe(false);
    expect(exclude).toEqual(
      expect.arrayContaining(["ipaddr.js", "vinext", "vinext/shims/link", "next/link"]),
    );
    for (const reactEntry of ["react", "react-dom", "react-dom/server"]) {
      expect(exclude).not.toContain(reactEntry);
    }
    expect(server.config.environments.ssr?.resolve?.external).toEqual(
      expect.arrayContaining(["react", "react-dom", "react-dom/server"]),
    );
    expect(optimizeDeps?.rolldownOptions?.plugins).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "vinext:import-meta-url:optimize-deps" }),
      ]),
    );
    expect(server.config.plugins).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "vinext:import-meta-url" })]),
    );
    expect(
      server.config.plugins.filter((plugin) =>
        ["vinext:serve-dependency-cjs-globals", "vinext:build-chunk-cjs-globals"].includes(
          plugin.name,
        ),
      ),
    ).toEqual([]);
  });

  it("resolves tsconfig path aliases (@/ imports)", async () => {
    const res = await fetch(`${baseUrl}/alias-test`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toContain("Pages Alias Test");
    // Component imported via @/components/heavy
    expect(html).toContain("Loaded via alias");
  });

  it("renders the about page", async () => {
    const res = await fetch(`${baseUrl}/about`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toContain("About");
    expect(html).toContain("This is the about page.");
  });

  // Next.js supports bundling Pages Router dependencies. The upstream test
  // verifies bundle inclusion, while this fixture separately exercises an
  // actual CJS dependency whose export is computed from __dirname at load.
  // Related Next.js coverage:
  // test/e2e/externals-pages-bundle/externals-pages-bundle.test.ts
  // https://github.com/vercel/next.js/blob/d470d18941a46a6bdd655ec63179eb60e6b44577/test/e2e/externals-pages-bundle/externals-pages-bundle.test.ts
  it("loads a bundled CommonJS dependency that reads its module directory", async () => {
    const res = await fetch(`${baseUrl}/cjs-dependency-globals`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toMatch(
      /<p id="runtime-path">.*next\/dist\/compiled\/regenerator-runtime\/runtime\.js<\/p>/,
    );
  });

  // Refs #1463: Pages Router should reject non-GET/HEAD methods to static
  // (no `getServerSideProps`) pages with a 405 + `Allow: GET, HEAD`.
  // Ported from Next.js: test/e2e/prerender.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/prerender.test.ts
  // ('should respond with 405 for POST to static page').
  it("returns 405 with Allow: GET, HEAD on POST to a static Pages page", async () => {
    const res = await fetch(`${baseUrl}/about`, { method: "POST" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
    expect(await res.text()).toContain("Method Not Allowed");
  });

  it("returns 405 for an existing public file after middleware, but lets misses route", async () => {
    const get = await fetch(`${baseUrl}/dedupe-script.js`);
    expect(get.status).toBe(200);
    expect(await get.text()).toContain("window.__vinextScriptDedupeExecutions");

    const head = await fetch(`${baseUrl}/dedupe-script.js`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");

    const existing = await fetch(`${baseUrl}/dedupe-script.js`, { method: "POST" });
    expect(existing.status).toBe(405);
    expect(existing.headers.get("allow")).toBe("GET, HEAD");
    expect(existing.headers.get("x-custom-middleware")).toBe("active");
    expect(await existing.text()).toBe("Method Not Allowed");

    const missing = await fetch(`${baseUrl}/missing-public-file.js`, { method: "POST" });
    expect(missing.status).not.toBe(405);
  });

  it("does not classify files under a disabled Vite publicDir as static assets", async () => {
    const disabled = await startFixtureServer(FIXTURE_DIR, { publicDir: false });
    try {
      const get = await fetch(`${disabled.baseUrl}/dedupe-script.js`);
      expect(get.status).not.toBe(200);

      const post = await fetch(`${disabled.baseUrl}/dedupe-script.js`, { method: "POST" });
      expect(post.status).not.toBe(405);
    } finally {
      await disabled.server.close();
    }
  });

  // Refs #1463: GSP (getStaticProps) pages are also "static" from the
  // routing perspective; POST should produce 405. Mirrors the Next.js
  // condition `(typeof components.Component === 'string' || isSSG)` in
  // `.nextjs-ref/packages/next/src/server/base-server.ts` around L2287.
  it("returns 405 with Allow: GET, HEAD on POST to a GSP page", async () => {
    const res = await fetch(`${baseUrl}/isr-test`, { method: "POST" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
  });

  // GET/HEAD must continue to work — guards against an over-broad fix.
  it("HEAD on a static Pages page still returns 200", async () => {
    const res = await fetch(`${baseUrl}/about`, { method: "HEAD" });
    expect(res.status).toBe(200);
  });

  // SSR pages (those with getServerSideProps) must NOT be blocked: the
  // page may legitimately read req.method inside getServerSideProps.
  // Next.js gates 405 on `(typeof components.Component === 'string' || isSSG)`
  // — gSSP routes are neither.
  it("does not return 405 on POST to a getServerSideProps page", async () => {
    const res = await fetch(`${baseUrl}/ssr`, { method: "POST" });
    expect(res.status).not.toBe(405);
  });

  // Tests that React 19 SSR preserves literal string action attributes.
  // Note: This is NOT testing server action invocation (unlike the upstream
  // Next.js test action-in-pages-router.test.ts which tests "use server" functions).
  // Regression test for issue #1476.
  it("preserves literal action:foo in form action attribute", async () => {
    const res = await fetch(`${baseUrl}/action-string-test`);
    expect(res.status).toBe(200);

    const html = await res.text();
    // React 19 may strip action: strings if it mistakes them for server action IDs.
    expect(html).toContain('action="action:foo"');
  });

  // Ported from Next.js: test/e2e/async-modules/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/async-modules/index.test.ts
  it("renders pages that use top-level await (async modules)", async () => {
    const res = await fetch(`${baseUrl}/async-modules-test`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toContain('<div id="app-value">hello</div>');
    expect(html).toContain('<div id="page-value">42</div>');
  });

  it("adds middleware CSP nonces to Pages Router next data", async () => {
    const res = await fetch(`${baseUrl}/dynamic-page?mw-csp-nonce=pages-response`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(
      "script-src 'nonce-pages-response' 'strict-dynamic';",
    );

    const html = await res.text();
    expect(html).toContain(
      '<script id="__NEXT_DATA__" type="application/json" nonce="pages-response">',
    );
  });

  it("renders Pages GSP HTML afresh for CSP nonce requests", async () => {
    const first = await fetch(`${baseUrl}/isr-test`);
    expect(first.status).toBe(200);
    expect(first.headers.get("x-vinext-cache")).toBeNull();
    expect(first.headers.get("cache-control")).toBe("no-store");
    const firstHtml = await first.text();
    expect(firstHtml).not.toContain("nonce=");

    const repeated = await fetch(`${baseUrl}/isr-test`);
    expect(repeated.status).toBe(200);
    expect(repeated.headers.get("x-vinext-cache")).toBeNull();
    expect(repeated.headers.get("cache-control")).toBe("no-store");
    await repeated.text();

    const second = await fetch(`${baseUrl}/isr-test?mw-csp-nonce=pages-isr`);
    expect(second.status).toBe(200);
    expect(second.headers.get("content-security-policy")).toBe(
      "script-src 'nonce-pages-isr' 'strict-dynamic';",
    );
    expect(second.headers.get("cache-control")).toBe("no-store");
    expect(second.headers.get("x-vinext-cache")).toBeNull();
    const secondHtml = await second.text();
    expect(secondHtml).toContain(
      '<script id="__NEXT_DATA__" type="application/json" nonce="pages-isr">',
    );
  });

  it("renders the SSR page with getServerSideProps data", async () => {
    const res = await fetch(`${baseUrl}/ssr`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toContain("Server-Side Rendered");
    expect(html).toContain("Hello from getServerSideProps");
    // Should have a timestamp
    expect(html).toContain("Rendered at:");
  });

  // Ported from Next.js: test/e2e/typescript/typescript.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/typescript/typescript.test.ts
  //
  // Next.js attaches `req.cookies` before Pages SSR in render.tsx:
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/render.tsx
  it("passes parsed request cookies to getServerSideProps", async () => {
    const emptyRes = await fetch(`${baseUrl}/ssr-cookies`);
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.text()).toContain('<pre id="cookies">{}</pre>');

    const res = await fetch(`${baseUrl}/ssr-cookies`, {
      headers: {
        Cookie: "_api_session=trusted; theme=dark",
      },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(
      '<pre id="cookies">{&quot;_api_session&quot;:&quot;trusted&quot;,&quot;theme&quot;:&quot;dark&quot;}</pre>',
    );
  });

  // Regression test for #1459: Next.js explicitly supports a Promise value
  // for `getServerSideProps` `props`. vinext must `await` the value before
  // serialising — otherwise pageProps end up as a Promise and the rendered
  // page shows empty values.
  it("awaits Promise-shaped getServerSideProps props", async () => {
    const res = await fetch(`${baseUrl}/ssr-promise-props`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toContain("SSR Promise Props");
    expect(html).toContain("world");
    // React SSR inserts a `<!-- -->` comment between text and expressions.
    expect(html).toMatch(/count:\s*(<!--\s*-->)?\s*42/);
    // The serialized __NEXT_DATA__ payload must contain the resolved values
    // (not an empty pageProps object).
    expect(html).toMatch(/"pageProps":\s*\{[^}]*"hello":\s*"world"/);
  });

  // Regression test for #1354: when a page declares `getServerSideProps` as
  // a local `const` and exports it via `export { getServerSideProps }`, the
  // client-bundle transform must strip the export specifier without
  // redeclaring the identifier. Prior to the fix, the build failed with
  // `Identifier 'getServerSideProps' has already been declared` under OXC.
  it("renders a page that exports gSSP via `export { ... }` named re-export", async () => {
    const res = await fetch(`${baseUrl}/gssp-named-export`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("gSSP via named export");
    expect(html).toContain("Hello from named-export gSSP");
  });

  it("getServerSideProps headers and status are applied to the response", async () => {
    const res = await fetch(`${baseUrl}/ssr-headers`);
    // gSSP sets statusCode = 201
    expect(res.status).toBe(201);
    const html = await res.text();
    expect(html).toContain("Headers were set");
    // Custom header set via res.setHeader
    expect(res.headers.get("x-custom-header")).toBe("hello-from-gssp");
    // Cookie set via res.setHeader("set-cookie", ...)
    const setCookie = res.headers.get("set-cookie");
    expect(setCookie).toContain("gssp_token=abc123");

    // The page's data response keeps gSSP's status too.
    const data = await fetch(`${baseUrl}/_next/data/test-build-id/ssr-headers.json`);
    expect(data.status).toBe(201);
    expect(data.headers.get("x-custom-header")).toBe("hello-from-gssp");
    await expect(data.json()).resolves.toMatchObject({
      pageProps: { greeting: "Headers were set" },
    });
  });

  // Regression for #1461: gSSP responses must carry the default Cache-Control
  // header that Next.js applies for getServerSideProps pages so CDNs and
  // browsers do not cache the per-request payload.
  it("sets the default Cache-Control header on getServerSideProps responses", async () => {
    const res = await fetch(`${baseUrl}/ssr`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  // Next.js development always overrides authored cache lifetimes.
  // Production preservation is covered in pages-router-prod/production.spec.ts.
  it("uses the development Cache-Control even when getServerSideProps sets one", async () => {
    const res = await fetch(`${baseUrl}/ssr-cache-control`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("getServerSideProps calling res.end() short-circuits the response", async () => {
    const res = await fetch(`${baseUrl}/ssr-res-end`);
    // gSSP calls res.end() with a JSON body and status 202
    expect(res.status).toBe(202);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("content-length")).toBe("35");
    const body = await res.json();
    expect(body).toEqual({ ok: true, source: "gssp-res-end" });
  });

  // Ported from Next.js: test/e2e/404-page/404-page.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/404-page/404-page.test.ts
  it("renders pages/404 for a TypeScript declaration file under pages/", async () => {
    for (const pathname of ["/declaration-file", "/declaration-file.d"]) {
      const res = await fetch(`${baseUrl}${pathname}`);
      expect(res.status).toBe(404);
      expect(await res.text()).toContain("Page Not Found");
    }
  });

  it("getServerSideProps returning notFound renders custom 404 page", async () => {
    const res = await fetch(`${baseUrl}/posts/missing`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-length")).toBeNull();
    expect(res.headers.get("content-type")).toBe("application/vnd.vinext.not-found+html");
    expect(res.headers.get("set-cookie")).toContain("missing=one; Path=/");
    expect(res.headers.get("set-cookie")).toContain("missing=two; Path=/");
    expect(res.headers.get("surrogate-control")).toBe("max-age=600s, delta=noop");
    const html = await res.text();
    // Should render the custom 404 page (pages/404.tsx), not plain text
    expect(html).toContain("Page Not Found");
    // Should be wrapped in the _app layout
    expect(html).toContain("app-wrapper");
  });

  it("preserves getServerSideProps headers on notFound data responses", async () => {
    const res = await fetch(`${baseUrl}/_next/data/test-build-id/posts/missing.json`, {
      headers: { Accept: "application/json", "x-nextjs-data": "1" },
    });

    expect(res.status).toBe(404);
    expect(res.headers.get("content-length")).toBeNull();
    expect(res.headers.get("content-type")).toBe("application/vnd.vinext.not-found+html");
    expect(res.headers.get("set-cookie")).toContain("missing=one; Path=/");
    expect(res.headers.get("set-cookie")).toContain("missing=two; Path=/");
    expect(res.headers.get("surrogate-control")).toBe("max-age=600s, delta=noop");
    await expect(res.json()).resolves.toEqual({ notFound: true });
  });

  // Regression for #1465: a getServerSideProps `{ redirect }` on an HTML
  // request emits a real HTTP redirect (so a hard navigation lands on the
  // destination).
  it("getServerSideProps returning redirect emits an HTTP redirect on HTML requests", async () => {
    const res = await fetch(`${baseUrl}/gssp-redirect`, { redirect: "manual" });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("/gssp-redirect-target");
  });

  // Regression for #1465: a getServerSideProps `{ redirect }` on a `_next/data`
  // request must NOT emit an HTTP redirect (fetch would follow it to non-JSON
  // HTML). Instead Next.js returns a 200 JSON envelope carrying `__N_REDIRECT`
  // / `__N_REDIRECT_STATUS` in pageProps, which the client router uses to
  // re-dispatch a fresh navigation (superseding the in-flight one). See
  // packages/next/src/server/render.tsx (`__N_REDIRECT`).
  it("getServerSideProps redirect returns __N_REDIRECT JSON on _next/data requests", async () => {
    // The dev `_next/data` endpoint matches the build id
    // `nextConfig.buildId ?? __VINEXT_BUILD_ID ?? "development"`; this fixture's
    // next.config.mjs sets `generateBuildId: () => "test-build-id"` (see
    // index.ts `_next/data` normalization).
    const res = await fetch(`${baseUrl}/_next/data/test-build-id/gssp-redirect.json`, {
      headers: { Accept: "application/json", "x-nextjs-data": "1" },
      redirect: "manual",
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("location")).toBeNull();

    const body = (await res.json()) as {
      __N_SSP?: boolean;
      appProps?: Record<string, unknown>;
      pageProps?: Record<string, unknown>;
    };
    expect((body as { __N_SSP?: boolean }).__N_SSP).toBe(true);
    expect(body.pageProps?.__N_REDIRECT).toBe("/gssp-redirect-target");
    expect(body.pageProps?.__N_REDIRECT_STATUS).toBe(307);
  });

  // The data envelope must carry an EXTERNAL redirect destination verbatim so
  // the client router hard-navigates to the right place (the client must not
  // fall back to the originating page URL — that would loop). See
  // handleDataRedirect() in shims/router.ts.
  it("preserves an external destination in __N_REDIRECT on _next/data requests", async () => {
    const res = await fetch(`${baseUrl}/_next/data/test-build-id/gssp-redirect-external.json`, {
      headers: { Accept: "application/json", "x-nextjs-data": "1" },
      redirect: "manual",
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { pageProps?: Record<string, unknown> };
    expect(body.pageProps?.__N_REDIRECT).toBe("https://example.com/landing");
  });

  // Next.js pages-handler.ts gives every getServerSideProps exit
  // `revalidate: 0` before it answers the redirect or notFound, so a shared
  // cache never stores the per-request result. Dev sends the same header.
  it("sends the getServerSideProps Cache-Control default on redirect and notFound exits", async () => {
    const dataHeaders = { Accept: "application/json", "x-nextjs-data": "1" };
    const document = await fetch(`${baseUrl}/gssp-redirect`, { redirect: "manual" });
    expect(document.status).toBe(307);
    expect(document.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );

    const data = await fetch(`${baseUrl}/_next/data/test-build-id/gssp-redirect.json`, {
      headers: dataHeaders,
    });
    expect(data.status).toBe(200);
    expect(data.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );

    const notFoundData = await fetch(
      `${baseUrl}/_next/data/test-build-id/gssp-not-found.json?hiding=true`,
      { headers: dataHeaders },
    );
    expect(notFoundData.status).toBe(404);
    expect(notFoundData.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );

    // The document 404 is a rendered page, which Next.js dev never caches.
    const notFoundDocument = await fetch(`${baseUrl}/gssp-not-found?hiding=true`);
    expect(notFoundDocument.status).toBe(404);
    expect(notFoundDocument.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps a getServerSideProps Cache-Control on redirects", async () => {
    const document = await fetch(`${baseUrl}/gssp-redirect-cache-control`, { redirect: "manual" });
    expect(document.status).toBe(308);
    expect(document.headers.get("cache-control")).toBe("public, s-maxage=60");

    const data = await fetch(
      `${baseUrl}/_next/data/test-build-id/gssp-redirect-cache-control.json`,
      {
        headers: { Accept: "application/json", "x-nextjs-data": "1" },
      },
    );
    expect(data.status).toBe(200);
    expect(data.headers.get("cache-control")).toBe("public, s-maxage=60");
  });

  it.each(["empty", "zero"])(
    "treats a falsy getServerSideProps Cache-Control (%s) as unset on redirects",
    async (value) => {
      const document = await fetch(`${baseUrl}/gssp-redirect-cache-control?value=${value}`, {
        redirect: "manual",
      });
      expect(document.status).toBe(308);
      expect(document.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );

      const data = await fetch(
        `${baseUrl}/_next/data/test-build-id/gssp-redirect-cache-control.json?value=${value}`,
        {
          headers: { Accept: "application/json", "x-nextjs-data": "1" },
        },
      );
      expect(data.status).toBe(200);
      expect(data.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
    },
  );

  // Next.js applies middleware and next.config headers to the response before
  // the page runs, so its `revalidate: 0` default only fills a missing
  // Cache-Control. Next.js dev still answers the rendered 404 with its
  // development page Cache-Control.
  it.each(["mw-cache-control", "config-cache-control"])(
    "keeps a %s Cache-Control on getServerSideProps redirect and notFound exits",
    async (param) => {
      const dataHeaders = { Accept: "application/json", "x-nextjs-data": "1" };
      const document = await fetch(`${baseUrl}/gssp-redirect?${param}=1`, { redirect: "manual" });
      expect(document.status).toBe(307);
      expect(document.headers.get("cache-control")).toBe("public, max-age=60");

      const data = await fetch(
        `${baseUrl}/_next/data/test-build-id/gssp-redirect.json?${param}=1`,
        {
          headers: dataHeaders,
        },
      );
      expect(data.status).toBe(200);
      expect(data.headers.get("cache-control")).toBe("public, max-age=60");

      const notFoundData = await fetch(
        `${baseUrl}/_next/data/test-build-id/gssp-not-found.json?hiding=true&${param}=1`,
        { headers: dataHeaders },
      );
      expect(notFoundData.status).toBe(404);
      expect(notFoundData.headers.get("cache-control")).toBe("public, max-age=60");

      // The handler's own Cache-Control still wins over the seeded one.
      const ownNotFoundData = await fetch(
        `${baseUrl}/_next/data/test-build-id/gssp-not-found.json?hiding=true&own-cache-control=1&${param}=1`,
        { headers: dataHeaders },
      );
      expect(ownNotFoundData.status).toBe(404);
      expect(ownNotFoundData.headers.get("cache-control")).toBe("s-maxage=5");

      for (const search of [
        `hiding=true&${param}=1`,
        `hiding=true&own-cache-control=1&${param}=1`,
      ]) {
        const notFoundDocument = await fetch(`${baseUrl}/gssp-not-found?${search}`);
        expect(notFoundDocument.status).toBe(404);
        expect(notFoundDocument.headers.get("cache-control")).toBe("no-store");
      }
    },
  );

  // Ported from Next.js: test/e2e/getserversideprops/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/getserversideprops/test/index.test.ts
  it("skips the custom 500 page for getServerSideProps errors in dev", async () => {
    capturedFrameworkSpans.length = 0;
    captureFrameworkSpans = true;
    try {
      const res = await fetch(`${baseUrl}/gssp-throw`);
      expect(res.status).toBe(500);
      expect(await res.text()).toContain("Internal Server Error");
    } finally {
      captureFrameworkSpans = false;
    }
    expect(
      capturedFrameworkSpans
        .filter(({ type }) => type === "NextNodeServer.findPageComponents")
        .map(({ attributes }) => attributes["next.route"]),
    ).toEqual(["/gssp-throw", "/_error"]);
  });

  it("renders dynamic routes with params", async () => {
    const res = await fetch(`${baseUrl}/posts/42`);
    expect(res.status).toBe(200);

    const html = await res.text();
    // React SSR inserts comment nodes between text and expressions:
    // "Post: <!-- -->42" — so we match with a regex instead
    expect(html).toMatch(/Post:\s*(<!--\s*-->)?\s*42/);
    expect(html).toContain("post-title");
    // Router should have correct pathname and query during SSR
    expect(html).toMatch(/Pathname:\s*(<!--\s*-->)?\s*\/posts\/\[id\]/);
    expect(html).toMatch(/Query ID:\s*(<!--\s*-->)?\s*42/);
  });

  it("keeps dynamic route params ahead of same-key search params during SSR", async () => {
    const res = await fetch(`${baseUrl}/posts/42?id=evil`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toMatch(/Post:\s*(<!--\s*-->)?\s*42/);
    expect(html).toMatch(/Query ID:\s*(<!--\s*-->)?\s*42/);
    expect(html).not.toMatch(/Query ID:\s*(<!--\s*-->)?\s*evil/);
  });

  it("next/compat/router: useRouter returns router object in Pages Router context", async () => {
    const res = await fetch(`${baseUrl}/compat-router-test`);
    expect(res.status).toBe(200);

    const html = await res.text();
    // The shared component detects Pages Router context (router !== null)
    expect(html).toContain('data-testid="router-context"');
    expect(html).toContain("pages-router");
    // The router pathname should reflect the current page
    expect(html).toContain('data-testid="router-pathname"');
    expect(html).toContain("/compat-router-test");
  });

  // Ported from Next.js: test/e2e/app-dir/params-hooks-compat/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/params-hooks-compat/index.test.ts
  // Under a static Pages Router SSR render, `next/navigation` sees the same
  // pre-ready Pages router state that the client uses for hydration. The ready
  // browser transition is covered by the app-router/pages-router-use-params e2e.
  it("next/navigation useParams is null for a pre-ready static Pages Router render", async () => {
    const res = await fetch(`${baseUrl}/nav-compat/foobar?a=pages`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const paramsMatch = html.match(/<pre id="use-params">([^<]*)<\/pre>/);
    expect(paramsMatch).not.toBeNull();
    expect(paramsMatch![1]).toBe("null");
  });

  it("next/navigation useSearchParams is empty for a pre-ready static Pages Router render", async () => {
    const res = await fetch(`${baseUrl}/nav-compat/foobar?q=pages`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const searchMatch = html.match(/<pre id="use-search-params">([^<]*)<\/pre>/);
    expect(searchMatch).not.toBeNull();
    const search = JSON.parse(searchMatch![1].replaceAll("&quot;", '"'));
    expect(search).toEqual({});
  });

  it("next/navigation defers a dynamic getStaticProps Pages route when rewrites are configured", async () => {
    const res = await fetch(`${baseUrl}/nav-compat-gsp/foobar`);
    expect(res.status).toBe(200);
    const html = await res.text();

    const paramsMatch = html.match(/<pre id="use-params">([^<]*)<\/pre>/);
    expect(paramsMatch).not.toBeNull();
    expect(paramsMatch![1]).toBe("null");

    const searchMatch = html.match(/<pre id="use-search-params">([^<]*)<\/pre>/);
    expect(searchMatch).not.toBeNull();
    const search = JSON.parse(searchMatch![1].replaceAll("&quot;", '"'));
    expect(search).toEqual({});
  });

  it("next/navigation treats Page.getInitialProps Pages routes as ready during SSR", async () => {
    const res = await fetch(`${baseUrl}/nav-compat-gip/foobar?q=pages`);
    expect(res.status).toBe(200);
    const html = await res.text();

    const paramsMatch = html.match(/<pre id="use-params">([^<]*)<\/pre>/);
    expect(paramsMatch).not.toBeNull();
    expect(JSON.parse(paramsMatch![1].replaceAll("&quot;", '"'))).toEqual({ slug: "foobar" });

    const searchMatch = html.match(/<pre id="use-search-params">([^<]*)<\/pre>/);
    expect(searchMatch).not.toBeNull();
    const search = JSON.parse(searchMatch![1].replaceAll("&quot;", '"'));
    expect(search).toEqual({ q: "pages" });
  });

  it("does not collapse encoded slashes onto nested routes in dev", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-encoded-dev-"));
    writeEncodedSlashPagesFixture(tmpDir);

    let tempServer: ViteDevServer | undefined;
    try {
      const started = await startFixtureServer(tmpDir);
      tempServer = started.server;

      const encodedRes = await fetch(`${started.baseUrl}/a%2Fb`);
      expect(encodedRes.status).toBe(404);
      expect(encodedRes.headers.get("x-encoded-slash-matcher")).toBe("matched");
      expect(await encodedRes.text()).not.toContain("nested blocked");

      const nestedRes = await fetch(`${started.baseUrl}/a/b`);
      expect(nestedRes.status).toBe(418);
      expect(await nestedRes.text()).toBe("nested blocked");
    } finally {
      await tempServer?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("returns 404 with custom 404 page for non-existent routes", async () => {
    const res = await fetch(`${baseUrl}/nonexistent`);
    expect(res.status).toBe(404);
    const html = await res.text();
    // Should render the custom 404 page
    expect(html).toContain("404 - Page Not Found");
    expect(html).toContain("does not exist");
    const nextDataMatch = html.match(
      /<script id="__NEXT_DATA__" type="application\/json"(?: nonce="[^"]+")?>([\s\S]*?)<\/script>/,
    );
    expect(nextDataMatch).toBeTruthy();
    expect(JSON.parse(nextDataMatch![1]).buildId).toBe("test-build-id");
  });

  // Ported from Next.js: test/e2e/app-dir/not-found-non-document-dynamic
  // (router-server.ts answers with `isNonHtmlSecFetchDest()`, Next.js 16.5).
  it("returns a plain-text 404 for subresource requests to unmatched routes", async () => {
    for (const dest of ["image", "font", "manifest", "script", "style"]) {
      for (const method of ["GET", "HEAD"]) {
        // A next.config rule sets a public Cache-Control on this path. In dev,
        // Vite's asset plugin answers a script request for an asset extension
        // (below), so the script request asks for a path without one.
        const pathname = dest === "script" ? "missing" : "missing.png";
        const res = await fetch(`${baseUrl}/subresource-404/${pathname}`, {
          method,
          headers: { "sec-fetch-dest": dest },
        });
        expect(res.status, `${method} ${dest}`).toBe(404);
        expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
        expect(res.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
        expect(await res.text()).toBe(method === "GET" ? "Not Found" : "");
      }
    }

    // Documents, frames and fetch() requests still get the custom 404 page.
    for (const dest of ["document", "iframe", "empty"]) {
      const res = await fetch(`${baseUrl}/nonexistent`, { headers: { "sec-fetch-dest": dest } });
      expect(res.status, dest).toBe(404);
      expect(await res.text()).toContain("404 - Page Not Found");
    }

    // As in Next.js, the request headers middleware leaves decide.
    const added = await fetch(`${baseUrl}/subresource-404/mw-add-dest.png`);
    expect(added.status).toBe(404);
    expect(added.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await added.text()).toBe("Not Found");
    const deleted = await fetch(`${baseUrl}/subresource-404/mw-delete-dest.png`, {
      headers: { "sec-fetch-dest": "image" },
    });
    expect(deleted.status).toBe(404);
    expect(await deleted.text()).toContain("404 - Page Not Found");
    // As in Next.js's 404 case, the status and content type win over a
    // middleware next() status and headers, for an unmatched path and a
    // `fallback: false` rejection; its other headers stay.
    for (const pathname of ["/subresource-404/mw-status.png", "/blog/mw-status-rejected"]) {
      const res = await fetch(`${baseUrl}${pathname}`, { headers: { "sec-fetch-dest": "image" } });
      expect(res.status, pathname).toBe(404);
      expect(res.headers.get("content-type"), pathname).toBe("text/plain; charset=utf-8");
      expect(res.headers.get("x-subresource-mw"), pathname).toBe("1");
      expect(await res.text()).toBe("Not Found");
    }

    // Next.js checks before its `_next/data` miss response, so a data miss
    // gets the same 404, while a fetch() of it keeps the JSON miss.
    const buildId = /"buildId":"([^"]+)"/.exec(await (await fetch(`${baseUrl}/about`)).text())?.[1];
    expect(buildId).toBeTruthy();
    const dataUrl = `${baseUrl}/_next/data/${buildId}/subresource-404/missing.json`;
    const dataMiss = await fetch(dataUrl, { headers: { "sec-fetch-dest": "image" } });
    expect(dataMiss.status).toBe(404);
    expect(dataMiss.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await dataMiss.text()).toBe("Not Found");
    const fetchedDataMiss = await fetch(dataUrl, { headers: { "sec-fetch-dest": "empty" } });
    // With middleware, Next.js's router-server.ts `invokeRender` answers the
    // miss with status 404 and `{}`.
    expect(fetchedDataMiss.status).toBe(404);
    expect(fetchedDataMiss.headers.get("content-type")).toContain("application/json");
    expect(await fetchedDataMiss.text()).toBe("{}");

    // Next.js routes a `fallback: false` rejection on (NoFallbackError) and
    // doesn't normalize a stale buildId's data URL (resolve-routes.ts), so
    // both reach the same 404 case.
    for (const pathname of ["/blog/nonexistent-post", "/_next/data/stale-build/about.json"]) {
      const res = await fetch(`${baseUrl}${pathname}`, { headers: { "sec-fetch-dest": "image" } });
      expect(res.status, pathname).toBe(404);
      expect(res.headers.get("content-type"), pathname).toBe("text/plain; charset=utf-8");
      expect(res.headers.get("cache-control"), pathname).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(await res.text()).toBe("Not Found");
    }
    const rejectedDocument = await fetch(`${baseUrl}/blog/nonexistent-post`, {
      headers: { "sec-fetch-dest": "document" },
    });
    expect(rejectedDocument.status).toBe(404);
    expect(await rejectedDocument.text()).toContain("404 - Page Not Found");
    const staleData = await fetch(`${baseUrl}/_next/data/stale-build/about.json`, {
      headers: { "sec-fetch-dest": "empty" },
    });
    expect(staleData.status).toBe(404);
    expect(staleData.headers.get("content-type")).toContain("application/json");

    // Vite dev only: its asset plugin answers a script request for an asset
    // extension with the asset's URL module before vinext sees it. It renders
    // no page; production sends the plain-text 404 (production server test).
    const viteAsset = await fetch(`${baseUrl}/subresource-404/missing.png`, {
      headers: { "sec-fetch-dest": "script" },
    });
    expect(viteAsset.status).toBe(200);
    expect(viteAsset.headers.get("content-type")).toBe("text/javascript");
    expect(await viteAsset.text()).toMatch(
      /^export default "\/@fs\/subresource-404\/missing\.png"/,
    );

    // A matched route is not affected.
    const matched = await fetch(`${baseUrl}/about`, { headers: { "sec-fetch-dest": "image" } });
    expect(matched.status).toBe(200);
    expect(matched.headers.get("content-type")).toContain("text/html");
  });

  // Ported from Next.js: test/integration/404-page/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/integration/404-page/test/index.test.ts
  it("answers a direct /404 request with 404 in dev", async () => {
    const res = await fetch(`${baseUrl}/404`);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("404 - Page Not Found");
  });

  // Next.js base-server.ts: a direct /404 render outside a data request
  // answers a non-HTML `Sec-Fetch-Dest` GET/HEAD with the plain-text 404
  // (`isNonHtmlSecFetchDest()`), without rendering pages/404.
  it("returns a plain-text 404 for subresource requests to /404 in dev", async () => {
    for (const dest of ["image", "font", "manifest"]) {
      for (const method of ["GET", "HEAD"]) {
        const res = await fetch(`${baseUrl}/404`, { method, headers: { "sec-fetch-dest": dest } });
        expect(res.status, `${method} ${dest}`).toBe(404);
        expect(res.headers.get("content-type"), `${method} ${dest}`).toBe(
          "text/plain; charset=utf-8",
        );
        expect(res.headers.get("cache-control"), `${method} ${dest}`).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
        expect(await res.text()).toBe(method === "GET" ? "Not Found" : "");
      }
    }

    // Documents, frames and fetch() requests still get the 404 page.
    for (const dest of ["document", "iframe", "empty"]) {
      const res = await fetch(`${baseUrl}/404`, { headers: { "sec-fetch-dest": dest } });
      expect(res.status, dest).toBe(404);
      expect(await res.text()).toContain("404 - Page Not Found");
    }

    // An RSC request is exempt, as in Next.js.
    const rsc = await fetch(`${baseUrl}/404`, { headers: { "sec-fetch-dest": "image", rsc: "1" } });
    expect(rsc.headers.get("content-type")).toContain("text/html");
    expect(await rsc.text()).toContain("404 - Page Not Found");
    // Next.js counts the request as RSC when it has `RSC: 1` before or after
    // middleware, so a request-header override that deletes or adds it still
    // renders the page.
    const rscOverride = await fetch(`${baseUrl}/subresource-404/mw-override-404`, {
      headers: { "sec-fetch-dest": "image", rsc: "1" },
    });
    expect(rscOverride.headers.get("content-type")).toContain("text/html");
    expect(await rscOverride.text()).toContain("404 - Page Not Found");
    const rscAdded = await fetch(`${baseUrl}/subresource-404/mw-add-rsc-404`, {
      headers: { "sec-fetch-dest": "image" },
    });
    expect(rscAdded.headers.get("content-type")).toContain("text/html");
    expect(await rscAdded.text()).toContain("404 - Page Not Found");

    // A getServerSideProps or getStaticProps notFound reaches the same check
    // through Next.js's render404(). The getServerSideProps headers stay,
    // under the plain-text 404's Content-Type and Cache-Control.
    const gsspNotFound = await fetch(`${baseUrl}/posts/missing`, {
      headers: { "sec-fetch-dest": "image" },
    });
    expect(gsspNotFound.status).toBe(404);
    expect(gsspNotFound.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(gsspNotFound.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(gsspNotFound.headers.get("set-cookie")).toContain("missing=two; Path=/");
    expect(gsspNotFound.headers.get("surrogate-control")).toBe("max-age=600s, delta=noop");
    expect(await gsspNotFound.text()).toBe("Not Found");
    const gspNotFound = await fetch(`${baseUrl}/subresource-404/gsp-not-found`, {
      headers: { "sec-fetch-dest": "image" },
    });
    expect(gspNotFound.status).toBe(404);
    expect(gspNotFound.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await gspNotFound.text()).toBe("Not Found");
    // A document request still gets the 404 page, from the stored notFound.
    const gspDocument = await fetch(`${baseUrl}/subresource-404/gsp-not-found`, {
      headers: { "sec-fetch-dest": "document" },
    });
    expect(gspDocument.status).toBe(404);
    expect(gspDocument.headers.has("x-vinext-pages-not-found-render")).toBe(false);
    expect(await gspDocument.text()).toContain("404 - Page Not Found");
    // An image request after the document request still gets the plain-text
    // 404, and a middleware rewrite's status and content type yield to it.
    const gspAfterDocument = await fetch(`${baseUrl}/subresource-404/gsp-not-found`, {
      headers: { "sec-fetch-dest": "image" },
    });
    expect(gspAfterDocument.status).toBe(404);
    expect(gspAfterDocument.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(gspAfterDocument.headers.has("x-vinext-pages-not-found-render")).toBe(false);
    expect(await gspAfterDocument.text()).toBe("Not Found");
    for (const rewritten of ["mw-rewrite-gsp-not-found.png", "mw-rewrite-gssp-not-found.png"]) {
      const response = await fetch(`${baseUrl}/subresource-404/${rewritten}`, {
        headers: { "sec-fetch-dest": "image" },
      });
      expect(response.status, rewritten).toBe(404);
      expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(response.headers.get("x-subresource-mw")).toBe("1");
      expect(response.headers.has("x-vinext-pages-not-found-render")).toBe(false);
      expect(await response.text()).toBe("Not Found");
      // Next.js sets the notFound 404 after middleware's status
      // (pages-handler.ts), so a document request gets 404 too.
      const document = await fetch(`${baseUrl}/subresource-404/${rewritten}`, {
        headers: { "sec-fetch-dest": "document" },
      });
      expect(document.status, rewritten).toBe(404);
      expect(await document.text()).toContain("404 - Page Not Found");
    }

    // A middleware rewrite to /404 gets it too, and its status and content
    // type yield to the 404's, as in Next.js; its other headers stay.
    const rewritten = await fetch(`${baseUrl}/subresource-404/mw-rewrite-404.png`, {
      headers: { "sec-fetch-dest": "image" },
    });
    expect(rewritten.status).toBe(404);
    expect(rewritten.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(rewritten.headers.get("x-subresource-mw")).toBe("1");
    expect(await rewritten.text()).toBe("Not Found");
  });

  // Ported from Next.js: test/integration/500-page/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/integration/500-page/test/index.test.ts
  it("answers a direct /500 request with 500 in dev", async () => {
    const res = await fetch(`${baseUrl}/500`);
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("custom pages/500");
  });

  // Next.js pages-handler.ts: "if we are rendering the error page it's not a
  // data request anymore", so /500 answers its HTML document with 500.
  it("answers a /500 data request with the 500 page in dev", async () => {
    const res = await fetch(`${baseUrl}/_next/data/test-build-id/500.json`);
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toContain("text/html");
    // Next.js's base-server.ts sets the matched path while the status is still
    // 200, before it gives a direct /500 request its status.
    expect(res.headers.get("x-nextjs-matched-path")).toBe("/500");
    expect(await res.text()).toContain("custom pages/500");
  });

  // Ported from Next.js: test/e2e/not-found-revalidate/not-found-revalidate.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/not-found-revalidate/not-found-revalidate.test.ts
  it("runs custom 404 getStaticProps for getStaticProps notFound in dev", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-dev-gsp-notfound-404-"));
    const pagesDir = path.join(tmpDir, "pages");
    fs.mkdirSync(pagesDir, { recursive: true });
    fs.symlinkSync(path.join(process.cwd(), "node_modules"), path.join(tmpDir, "node_modules"));
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ type: "module" }));
    fs.writeFileSync(path.join(pagesDir, "_app.tsx"), PAGES_APP_COMPONENT);
    fs.writeFileSync(
      path.join(pagesDir, "404.tsx"),
      `let renders = 0;

export async function getStaticProps(context) {
  return {
    props: {
      marker: \`404 page \${++renders}\`,
      paramsAreUndefined: context.params === undefined,
    },
    revalidate: 6000,
  };
}

export default function Custom404({ marker }: { marker: string }) {
  return <p id="not-found">{marker}</p>;
}
`,
    );
    fs.writeFileSync(
      path.join(pagesDir, "[slug].tsx"),
      `export default function Page() {
  return <p>unexpected page</p>;
}

export async function getStaticProps() {
  return { notFound: true, revalidate: 1 };
}

export async function getStaticPaths() {
  return { paths: [], fallback: "blocking" };
}
`,
    );

    let tempServer: ViteDevServer | undefined;
    try {
      const started = await startFixtureServer(tmpDir);
      tempServer = started.server;

      capturedFrameworkSpans.length = 0;
      captureFrameworkSpans = true;
      const first = await fetch(`${started.baseUrl}/first`);
      captureFrameworkSpans = false;
      expect(first.status).toBe(404);
      expect(first.headers.get("x-nextjs-cache")).toBe("HIT");
      expect(first.headers.get("x-vinext-cache")).toBeNull();
      expect(first.headers.get("cache-control")).toBe("no-store");
      const firstHtml = await first.text();
      expect(firstHtml).toContain('<p id="not-found">404 page 1</p>');
      expect(firstHtml).toContain('"paramsAreUndefined":true');
      expect(
        capturedFrameworkSpans
          .filter(({ type }) => type === "Render.getStaticProps")
          .map(({ name }) => name),
      ).toEqual(["getStaticProps /[slug]", "getStaticProps /404"]);
      expect(
        capturedFrameworkSpans
          .filter(({ type }) => type === "NextNodeServer.findPageComponents")
          .map(({ attributes }) => attributes["next.route"]),
      ).toEqual(["/[slug]", "/404"]);

      const second = await fetch(`${started.baseUrl}/first`);
      expect(second.status).toBe(404);
      expect(second.headers.get("x-nextjs-cache")).toBe("HIT");
      expect(second.headers.get("x-vinext-cache")).toBeNull();
      expect(second.headers.get("cache-control")).toBe("no-store");
      const secondHtml = await second.text();
      expect(secondHtml).toContain('<p id="not-found">404 page 2</p>');
      expect(secondHtml).toContain('"paramsAreUndefined":true');
    } finally {
      captureFrameworkSpans = false;
      await tempServer?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("honors a custom 404 getStaticProps redirect in dev", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-dev-404-redirect-"));
    const pagesDir = path.join(tmpDir, "pages");
    fs.mkdirSync(pagesDir, { recursive: true });
    fs.symlinkSync(path.join(process.cwd(), "node_modules"), path.join(tmpDir, "node_modules"));
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ type: "module" }));
    fs.writeFileSync(
      path.join(tmpDir, "next.config.mjs"),
      'export default { generateBuildId: async () => "test-build-id" };\n',
    );
    fs.writeFileSync(path.join(pagesDir, "_app.tsx"), PAGES_APP_COMPONENT);
    fs.writeFileSync(
      path.join(pagesDir, "404.tsx"),
      `export async function getStaticProps() {
  return { redirect: { destination: "/target", permanent: false } };
}

export default function Custom404() {
  return <p>unexpected 404 render</p>;
}
`,
    );
    fs.writeFileSync(
      path.join(pagesDir, "target.tsx"),
      `export default function Target() {
  return <p>target</p>;
}
`,
    );

    let tempServer: ViteDevServer | undefined;
    try {
      const started = await startFixtureServer(tmpDir);
      tempServer = started.server;

      const response = await fetch(`${started.baseUrl}/missing`, { redirect: "manual" });
      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe("/target");
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.get("x-nextjs-cache")).toBe("HIT");

      const dataResponse = await fetch(`${started.baseUrl}/_next/data/test-build-id/404.json`, {
        redirect: "manual",
      });
      expect(dataResponse.status).toBe(200);
      expect(dataResponse.headers.get("location")).toBeNull();
      await expect(dataResponse.json()).resolves.toMatchObject({
        pageProps: { __N_REDIRECT: "/target", __N_REDIRECT_STATUS: 307 },
      });
    } finally {
      await tempServer?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects notFound returned by custom 404 getStaticProps in dev", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-dev-404-not-found-"));
    const pagesDir = path.join(tmpDir, "pages");
    fs.mkdirSync(pagesDir, { recursive: true });
    fs.symlinkSync(path.join(process.cwd(), "node_modules"), path.join(tmpDir, "node_modules"));
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ type: "module" }));
    fs.writeFileSync(
      path.join(tmpDir, "next.config.mjs"),
      'export default { generateBuildId: async () => "test-build-id" };\n',
    );
    fs.writeFileSync(path.join(pagesDir, "_app.tsx"), PAGES_APP_COMPONENT);
    fs.writeFileSync(
      path.join(pagesDir, "404.tsx"),
      `export async function getStaticProps() {
  return { notFound: true };
}

export default function Custom404() {
  return <p>unexpected 404 render</p>;
}
`,
    );

    let tempServer: ViteDevServer | undefined;
    try {
      const started = await startFixtureServer(tmpDir);
      tempServer = started.server;

      const response = await fetch(`${started.baseUrl}/missing`);
      expect(response.status).toBe(500);
      expect(await response.text()).toContain("The /404 page can not return notFound");

      const dataResponse = await fetch(`${started.baseUrl}/_next/data/test-build-id/404.json`);
      expect(dataResponse.status).toBe(500);
      expect(await dataResponse.text()).toContain("Internal Server Error");
    } finally {
      await tempServer?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Ported from Next.js: test/e2e/revalidate-reason/revalidate-reason.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/revalidate-reason/revalidate-reason.test.ts
  it("does not cache terminal getStaticProps results in dev", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-dev-terminal-gsp-"));
    const pagesDir = path.join(tmpDir, "pages");
    fs.mkdirSync(pagesDir, { recursive: true });
    fs.symlinkSync(path.join(process.cwd(), "node_modules"), path.join(tmpDir, "node_modules"));
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ type: "module" }));
    fs.writeFileSync(path.join(pagesDir, "_app.tsx"), PAGES_APP_COMPONENT);
    fs.writeFileSync(
      path.join(pagesDir, "404.tsx"),
      `export default function Custom404() {
  return <p id="not-found">404 page</p>;
}
`,
    );
    fs.writeFileSync(
      path.join(pagesDir, "not-found.tsx"),
      `let renders = 0;

export async function getStaticProps() {
  renders += 1;
  return renders === 1
    ? { notFound: true, revalidate: 60 }
    : { props: { marker: \`notFound render \${renders}\` }, revalidate: 60 };
}

export default function Page({ marker }: { marker: string }) {
  return <p id="marker">{marker}</p>;
}
`,
    );
    fs.writeFileSync(
      path.join(pagesDir, "redirect.tsx"),
      `let renders = 0;

export async function getStaticProps() {
  renders += 1;
  return renders === 1
    ? { redirect: { destination: "/target", permanent: false }, revalidate: 60 }
    : { props: { marker: \`redirect render \${renders}\` }, revalidate: 60 };
}

export default function Page({ marker }: { marker: string }) {
  return <p id="marker">{marker}</p>;
}
`,
    );
    fs.writeFileSync(
      path.join(pagesDir, "target.tsx"),
      `export default function Target() {
  return <p>redirect target</p>;
}
`,
    );

    let tempServer: ViteDevServer | undefined;
    try {
      const started = await startFixtureServer(tmpDir);
      tempServer = started.server;

      const firstNotFound = await fetch(`${started.baseUrl}/not-found`);
      expect(firstNotFound.status).toBe(404);
      const secondNotFound = await fetch(`${started.baseUrl}/not-found`);
      expect(secondNotFound.status).toBe(200);
      expect(await secondNotFound.text()).toContain("notFound render 2");

      const firstRedirect = await fetch(`${started.baseUrl}/redirect`, { redirect: "manual" });
      expect(firstRedirect.status).toBe(307);
      expect(firstRedirect.headers.get("location")).toBe("/target");
      const secondRedirect = await fetch(`${started.baseUrl}/redirect`, { redirect: "manual" });
      expect(secondRedirect.status).toBe(200);
      expect(await secondRedirect.text()).toContain("redirect render 2");
    } finally {
      await tempServer?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("skips data cache reads while res.revalidate() regenerates a page in dev", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-dev-on-demand-cache-"));
    const pagesDir = path.join(tmpDir, "pages");
    fs.mkdirSync(path.join(pagesDir, "api"), { recursive: true });
    fs.symlinkSync(path.join(process.cwd(), "node_modules"), path.join(tmpDir, "node_modules"));
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ type: "module" }));
    fs.writeFileSync(path.join(pagesDir, "_app.tsx"), PAGES_APP_COMPONENT);
    fs.writeFileSync(
      path.join(pagesDir, "cached.tsx"),
      `import { unstable_cache } from "next/cache";

let calls = 0;
const getValue = unstable_cache(async () => \`value \${++calls}\`, ["on-demand-dev"], {
  revalidate: 3600,
});

export async function getStaticProps() {
  return { props: { value: await getValue() }, revalidate: 3600 };
}

export default function Page({ value }: { value: string }) {
  return <p id="value">{value}</p>;
}
`,
    );
    fs.writeFileSync(
      path.join(pagesDir, "api", "revalidate.ts"),
      `export default async function handler(req, res) {
  await res.revalidate("/cached");
  res.json({ revalidated: true });
}
`,
    );

    let tempServer: ViteDevServer | undefined;
    try {
      const started = await startFixtureServer(tmpDir);
      tempServer = started.server;

      expect(await (await fetch(`${started.baseUrl}/cached`)).text()).toContain("value 1");
      expect(await (await fetch(`${started.baseUrl}/cached`)).text()).toContain("value 1");

      const revalidate = await fetch(`${started.baseUrl}/api/revalidate`);
      expect(await revalidate.json()).toEqual({ revalidated: true });

      // The on-demand render skipped the stored value and stored a fresh one.
      expect(await (await fetch(`${started.baseUrl}/cached`)).text()).toContain("value 2");
    } finally {
      await tempServer?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("renders next/head tags in SSR HTML <head>", async () => {
    const res = await fetch(`${baseUrl}/`);
    const html = await res.text();
    // Index page has <Head><title>Hello vinext</title></Head>
    // This should appear in the actual <head> of the HTML
    expect(html).toContain("<title");
    expect(html).toContain("Hello vinext");
    // The title tag should be in <head>, not in <body>
    const headSection = html.split("</head>")[0];
    expect(headSection).toContain("Hello vinext");

    // Ported from Next.js: test/e2e/next-head/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/next-head/index.test.ts
    const headContents = html.match(/<head[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? "";
    expect(headContents.trimStart()).toMatch(/^<meta charset="utf-8"/);
    expect(headContents.indexOf('name="viewport"')).toBeGreaterThan(
      headContents.indexOf('charset="utf-8"'),
    );
    expect(headContents.indexOf('name="description"')).toBeGreaterThan(
      headContents.indexOf('name="viewport"'),
    );
  });

  // Ported from Next.js: test/development/pages-dir/client-navigation/rendering-head.test.ts
  // https://github.com/vercel/next.js/blob/v16.2.6/test/development/pages-dir/client-navigation/rendering-head.test.ts
  it("replaces the default charset and viewport with unkeyed next/head tags", async () => {
    const html = await (await fetch(`${baseUrl}/head-priority`)).text();
    const headContents = html.match(/<head[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? "";

    // "header helper dedupes tags": only the page's charset and viewport remain.
    expect(headContents.match(/<meta charset=/g)).toHaveLength(1);
    expect(headContents.match(/<meta name="viewport" /g)).toHaveLength(1);
    // "should place charset element at the top of <head>": the next/head tags
    // lead <head>, ahead of the children of _document's <Head>.
    const nextHeadTags =
      '<meta charset="iso-8859-5" data-next-head="" />' +
      '<meta name="viewport" content="width=device-width,initial-scale=1" data-next-head="" />' +
      '<meta name="title" content="head title" data-next-head="" />';
    expect(headContents.trimStart().slice(0, nextHeadTags.length)).toBe(nextHeadTags);
    expect(headContents.indexOf('<meta name="description"')).toBeGreaterThan(nextHeadTags.length);
  });

  it("rerenders GSP pages without carrying prior render state", async () => {
    const firstRes = await fetch(`${baseUrl}/isr-second-render-state`);
    expect(firstRes.status).toBe(200);
    expect(firstRes.headers.get("x-vinext-cache")).toBeNull();
    const firstHtml = await firstRes.text();
    expect(firstHtml).toContain('data-testid="head-before">0<');
    expect(firstHtml).toContain('data-testid="private-cache-before">0<');
    expect(firstHtml).toContain('data-testid="inserted-html-before">0<');

    const secondRes = await fetch(`${baseUrl}/isr-second-render-state`);
    expect(secondRes.status).toBe(200);
    expect(secondRes.headers.get("x-vinext-cache")).toBeNull();
    const secondHtml = await secondRes.text();
    expect(secondHtml).toContain('data-testid="head-before">0<');
    expect(secondHtml).toContain('data-testid="private-cache-before">0<');
    expect(secondHtml).toContain('data-testid="inserted-html-before">0<');
  });

  it("includes __NEXT_DATA__ script tag", async () => {
    const res = await fetch(`${baseUrl}/`);
    const html = await res.text();
    expect(html).toContain("__NEXT_DATA__");
  });

  it("emits the resolved dev build ID so Pages Router data requests are addressable", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-dev-build-id-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    let started: Awaited<ReturnType<typeof startFixtureServer>> | undefined;

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });
      await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "index.tsx"),
        `export default function Home() { return <h1>Home</h1>; }\n`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "about.tsx"),
        `export function getServerSideProps() {
  return { props: { source: "about-data" } };
}
export default function About({ source }) { return <h1>{source}</h1>; }
`,
      );
      started = await startFixtureServer(tmpRoot);
      const response = await fetch(`${started.baseUrl}/`);
      expect(response.status).toBe(200);
      const html = await response.text();
      const nextDataMatch = html.match(
        /<script id="__NEXT_DATA__" type="application\/json"(?: nonce="[^"]+")?>([\s\S]*?)<\/script>/,
      );
      expect(nextDataMatch).toBeTruthy();
      const nextData = JSON.parse(nextDataMatch![1]) as { buildId?: string };

      // Next.js' dev server returns "development" from getBuildId(), and its
      // renderer always serializes that value into __NEXT_DATA__. Vinext may
      // resolve an opaque ID instead, but the emitted value must be present and
      // accepted by the dev data-route parser.
      // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/dev/next-dev-server.ts
      // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/render.tsx
      expect(nextData.buildId).toEqual(expect.any(String));
      expect(nextData.buildId).not.toHaveLength(0);

      const dataResponse = await fetch(
        `${started.baseUrl}/_next/data/${nextData.buildId}/about.json`,
      );
      expect(dataResponse.status).toBe(200);
      await expect(dataResponse.json()).resolves.toMatchObject({
        pageProps: { source: "about-data" },
      });
    } finally {
      await started?.server.close();
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  // Dev/prod parity: the production client entry exposes
  // `window.__VINEXT_PAGE_PATTERNS__` so the next/navigation compat hooks can
  // resolve a dynamic route pattern from a resolved path. Dev must expose the
  // same global (in Next.js bracket format, including dynamic patterns) so the
  // hooks behave identically in both runtimes.
  it("exposes __VINEXT_PAGE_PATTERNS__ in dev for next/navigation compat", async () => {
    const res = await fetch(`${baseUrl}/`);
    const html = await res.text();
    // Route patterns contain `]` (e.g. "/posts/[slug]"), so anchor the capture
    // on the closing `</script>` rather than the first `]`.
    const match = html.match(/window\.__VINEXT_PAGE_PATTERNS__=(\[.*?\])<\/script>/);
    expect(match).toBeTruthy();
    const patterns = JSON.parse(match![1]!) as string[];
    expect(Array.isArray(patterns)).toBe(true);
    // pages-basic has dynamic routes — they must be serialized in bracket form.
    expect(patterns.some((p) => p.includes("["))).toBe(true);
  });

  it("includes the Vite client script for HMR", async () => {
    const res = await fetch(`${baseUrl}/`);
    const html = await res.text();
    expect(html).toContain("@vite/client");
  });

  it("installs the vinext dev error overlay in the hydration script", async () => {
    const res = await fetch(`${baseUrl}/`);
    const html = await res.text();
    const hydrationProxyPath = getHtmlProxyScriptPath(html);
    expect(hydrationProxyPath).toBeDefined();

    const hydrationProxy = await fetch(new URL(hydrationProxyPath!, baseUrl)).then((response) =>
      response.text(),
    );
    expect(hydrationProxy).toContain("dev-error-overlay");
    expect(hydrationProxy).toContain("overlay.interceptPagesDevConsoleErrors()");
    expect(hydrationProxy).toContain("overlay.installDevErrorOverlay()");
    expect(hydrationProxy).toContain("overlay.installViteHmrErrorHandler(import.meta.hot)");
    expect(hydrationProxy).toContain("overlay.reportInitialDevServerErrors()");
    expect(hydrationProxy).toContain(
      'hydrateRoot(document.getElementById("__next"), element, hydrateRootOptions)',
    );
    // The dev hydration script publishes the reactStrictMode flag so
    // wrapWithRouterContext applies the <React.StrictMode> wrap (dev-only, where
    // StrictMode actually fires). This fixture does not set reactStrictMode, so
    // the Pages Router default (OFF) is emitted.
    expect(hydrationProxy).toContain("window.__VINEXT_REACT_STRICT_MODE__ = false;");
  });

  it("wraps pages with custom _app.tsx", async () => {
    const res = await fetch(`${baseUrl}/`);
    const html = await res.text();
    // _app.tsx wraps with an #app-wrapper div and a global nav
    expect(html).toContain("app-wrapper");
    expect(html).toContain("My App");
  });

  it("_app.tsx wrapping works on all pages", async () => {
    const res = await fetch(`${baseUrl}/about`);
    const html = await res.text();
    expect(html).toContain("app-wrapper");
    expect(html).toContain("About");
  });

  it("uses custom _document.tsx for HTML shell", async () => {
    const res = await fetch(`${baseUrl}/`);
    const html = await res.text();
    // Custom _document sets lang="en" on <html>
    expect(html).toContain('lang="en"');
    // Custom _document adds a meta description
    expect(html).toContain("A vinext test app");
    // Custom _document sets className on body
    expect(html).toContain("custom-body");
  });

  // Next.js requires special Pages files to carry the configured compound
  // extension too (for example `_app.page.tsx`).
  // https://nextjs.org/docs/pages/api-reference/config/next-config-js/pageExtensions
  it("loads custom _app and _document files with compound pageExtensions in dev", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-special-extensions-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });
      await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
      await fsp.writeFile(
        path.join(tmpRoot, "next.config.mjs"),
        `export default { pageExtensions: ["page.tsx", "page.ts"] };\n`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "_app.page.tsx"),
        `export default function App({ Component, pageProps }) {
  return <main data-testid="compound-app"><Component {...pageProps} /></main>;
}
`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "_document.page.tsx"),
        `import Document, { Head, Html, Main, NextScript } from "next/document";
export default class CustomDocument extends Document {
  render() {
    return <Html><Head /><body data-testid="compound-document"><Main /><NextScript /></body></Html>;
  }
}
`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "index.page.tsx"),
        `export default function Home() { return <p>compound extension page</p>; }\n`,
      );

      const started = await startFixtureServer(tmpRoot);
      try {
        const response = await fetch(`${started.baseUrl}/`);
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html).toContain('data-testid="compound-app"');
        expect(html).toContain('data-testid="compound-document"');

        const nextDataMatch = html.match(
          /<script id="__NEXT_DATA__" type="application\/json"(?: nonce="[^"]+")?>([\s\S]*?)<\/script>/,
        );
        expect(nextDataMatch).toBeTruthy();
        const nextData = JSON.parse(nextDataMatch![1]);
        expect(nextData.__vinext.appModuleUrl).toBe("/pages/_app.page.tsx");

        const hydrationProxyPath = getHtmlProxyScriptPath(html);
        expect(hydrationProxyPath).toBeDefined();
        const hydrationProxy = await fetch(new URL(hydrationProxyPath!, started.baseUrl)).then(
          (proxyResponse) => proxyResponse.text(),
        );
        expect(hydrationProxy).toContain("/pages/_app.page.tsx");

        const notFoundResponse = await fetch(`${started.baseUrl}/missing`);
        expect(notFoundResponse.status).toBe(404);
        const notFoundHtml = await notFoundResponse.text();
        expect(notFoundHtml).toContain('data-testid="compound-app"');
        expect(notFoundHtml).toContain('data-testid="compound-document"');
      } finally {
        await started.server.close();
      }
    } finally {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  // Vite and Next.js both resolve the project root through symlinks, so module
  // URLs stay root-relative when the root is given as a symlinked path.
  // A plugin that enables resolve.preserveSymlinks from a later config hook
  // must not leave Vite on the symlinked root while vinext uses the real one.
  const preserveSymlinksPlugin: Plugin = {
    name: "test:preserve-symlinks",
    config: () => ({ resolve: { preserveSymlinks: true } }),
  };
  it.each([
    ["an auto-detected appDir", null, []],
    ["an explicit appDir", undefined, []],
    ["a later plugin enabling preserveSymlinks", undefined, [preserveSymlinksPlugin]],
  ] as const)(
    "serves root-relative module URLs for a symlinked project root with %s in dev",
    async (_label, appDir, prependPlugins) => {
      const linkDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-symlinked-root-"));
      const linkedRoot = path.join(linkDir, "pages-basic");
      try {
        await fsp.symlink(FIXTURE_DIR, linkedRoot, "junction");
        const started = await startFixtureServer(linkedRoot, {
          appDir,
          prependPlugins: [...prependPlugins],
        });
        try {
          const html = await fetch(`${started.baseUrl}/about`).then((response) => response.text());
          const nextData = JSON.parse(
            html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1] ?? "{}",
          );
          expect(nextData.__vinext.pageModuleUrl).toBe("/pages/about.tsx");
          expect(nextData.__vinext.appModuleUrl).toBe("/pages/_app.tsx");
        } finally {
          await started.server.close();
        }
      } finally {
        await fsp.rm(linkDir, { recursive: true, force: true });
      }
    },
  );

  // --- API Routes ---

  it("handles API routes returning JSON", async () => {
    const res = await fetch(`${baseUrl}/api/hello`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");

    const data = await res.json();
    expect(data).toEqual({ message: "Hello from API!" });
  });

  // Ported from Next.js: test/e2e/api-support/api-support.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/api-support/api-support.test.ts
  //
  // Next.js attaches `req.cookies` before Pages API handlers in api-resolver.ts:
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/api-utils/node/api-resolver.ts
  it("passes parsed request cookies to API routes", async () => {
    const emptyRes = await fetch(`${baseUrl}/api/cookies`);
    expect(emptyRes.status).toBe(200);
    await expect(emptyRes.json()).resolves.toEqual({});

    const res = await fetch(`${baseUrl}/api/cookies`, {
      headers: {
        Cookie: "_api_session=trusted; theme=dark",
      },
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      _api_session: "trusted",
      theme: "dark",
    });
  });

  // Next.js API routes get a real Node ServerResponse, so res.appendHeader()
  // (Node 18.3+) works and its cookies follow middleware's.
  it("supports res.appendHeader in API routes after middleware cookies", async () => {
    const res = await fetch(`${baseUrl}/api/append-header`);
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual(["mw=1; Path=/", "h=1; Path=/"]);
    expect(res.headers.get("x-multi")).toBe("a, b");
    await expect(res.json()).resolves.toEqual({
      ok: true,
      multi: ["a", "b"],
      headersMulti: ["a", "b"],
    });
  });

  // Like Next.js, a trailing-slash API request is redirected before
  // middleware runs, so its exact-pathname branch still applies.
  it("redirects a trailing-slash API route request before middleware", async () => {
    const res = await fetch(`${baseUrl}/api/append-header/?a=1`, { redirect: "manual" });
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("/api/append-header?a=1");
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(res.headers.get("x-custom-middleware")).toBeNull();

    const followed = await fetch(`${baseUrl}/api/append-header/`);
    expect(followed.status).toBe(200);
    expect(followed.url).toBe(`${baseUrl}/api/append-header`);
    expect(followed.headers.getSetCookie()).toEqual(["mw=1; Path=/", "h=1; Path=/"]);
  });

  it("rejects res.appendHeader after the API route wrote its headers", async () => {
    const res = await fetch(`${baseUrl}/api/append-header-after-write`);
    expect(res.status).toBe(200);
    expect(res.headers.has("x-late")).toBe(false);
    expect(await res.text()).toBe("start:ERR_HTTP_HEADERS_SENT");
  });

  // Next.js proxies a next.config external rewrite without the headers it
  // staged, and sets the upstream's headers over a middleware rewrite's.
  it.each(EXTERNAL_REWRITE_HEADER_CASES)(
    "applies config and middleware headers to external rewrites like Next.js for $path",
    async ({ path: requestPath, ...expected }) => {
      expect(await requestExternalRewriteHeaders(baseUrl, requestPath)).toEqual({
        status: 200,
        cacheControl: "public, max-age=60",
        upstreamHeader: "1",
        ...expected,
      });
    },
  );

  // Next.js forwards the fields a client names in Connection, so the client
  // can neither drop middleware's request headers nor fail the proxy.
  it.each(EXTERNAL_REWRITE_PATHS)(
    "keeps request headers the client names in Connection for %s",
    async (requestPath) => {
      expect(await requestExternalRewriteWithConnectionTokens(baseUrl, requestPath)).toEqual({
        status: 200,
        middlewareRequestHeader: "1",
        clientNominatedHeader: "1",
      });
    },
  );

  // Next.js stages next.config headers before middleware, and middleware's
  // own Set-Cookie replaces a config one.
  it.each([
    { path: "/config-cookie-page", cookies: ["config-cookie=1; Path=/"] },
    { path: "/config-cookie-page?middleware-cookie", cookies: ["middleware-cookie=1; Path=/"] },
    { path: "/config-cookie-page?empty-middleware-cookie", cookies: ["config-cookie=1; Path=/"] },
    { path: "/config-cookie-redirect", cookies: ["config-cookie=1; Path=/"] },
    { path: "/config-cookie-redirect?middleware-cookie", cookies: ["middleware-cookie=1; Path=/"] },
    {
      path: "/config-cookie-redirect?empty-middleware-cookie",
      cookies: ["config-cookie=1; Path=/"],
    },
    {
      path: "/config-cookie-response?empty-middleware-cookie",
      cookies: ["config-cookie=1; Path=/"],
    },
    { path: "/config-cookie-response", cookies: ["config-cookie=1; Path=/"] },
    { path: "/config-cookie-response?middleware-cookie", cookies: ["middleware-cookie=1; Path=/"] },
  ])("orders next.config Set-Cookie like Next.js for $path", async ({ path, cookies }) => {
    // Read raw headers: fetch() hides an empty Set-Cookie line.
    const rawCookies = await new Promise<string[]>((resolve, reject) => {
      httpGet(`${baseUrl}${path}`, (res) => {
        res.resume();
        resolve(res.headers["set-cookie"] ?? []);
      }).on("error", reject);
    });
    expect(rawCookies).toEqual(cookies);
  });

  it("handles dynamic API routes with query params", async () => {
    const res = await fetch(`${baseUrl}/api/users/123`);
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data).toEqual({ user: { id: "123", name: "User 123" } });
  });

  // Next.js parity: Pages API routes are matched by the PagesAPIRouteMatcherProvider,
  // not by a generic file-extension/static-asset preflight.
  // Source: packages/next/src/server/base-server.ts#getRouteMatchers
  it("handles dotted dynamic API route segments in dev", async () => {
    const res = await fetch(`${baseUrl}/api/users/alpha.beta`);
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data).toEqual({ user: { id: "alpha.beta", name: "User alpha.beta" } });
  });

  it("keeps dynamic API route params ahead of same-key query params", async () => {
    const res = await fetch(`${baseUrl}/api/users/123?id=evil`);
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data).toEqual({ user: { id: "123", name: "User 123" } });
  });

  // Ported from Next.js: test/integration/api-support/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/integration/api-support/test/index.test.ts
  it("returns 400 for invalid JSON bodies on Pages API routes", async () => {
    const res = await fetch(`${baseUrl}/api/parse`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: `{"message":Invalid"}`,
    });

    expect(res.status).toBe(400);
    expect(res.statusText).toBe("Invalid JSON");
    expect(await res.text()).toBe("Invalid JSON");
  });

  it("parses empty JSON bodies on Pages API routes as {}", async () => {
    const res = await fetch(`${baseUrl}/api/parse`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "",
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  });

  it("preserves duplicate urlencoded body keys on Pages API routes", async () => {
    const res = await fetch(`${baseUrl}/api/parse`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "tag=a&tag=b&tag=c",
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tag: ["a", "b", "c"] });
  });

  it("parses empty urlencoded bodies on Pages API routes as {}", async () => {
    const res = await fetch(`${baseUrl}/api/parse`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "",
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  });

  it("parses application/ld+json bodies on Pages API routes", async () => {
    const res = await fetch(`${baseUrl}/api/parse`, {
      method: "POST",
      headers: { "Content-Type": "application/ld+json; charset=utf-8" },
      body: JSON.stringify({ title: "doc" }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ title: "doc" });
  });

  it("sends Buffer payloads from res.send() as raw bytes", async () => {
    const res = await fetch(`${baseUrl}/api/send-buffer`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/octet-stream");
    expect(res.headers.get("content-length")).toBe("3");

    const body = Buffer.from(await res.arrayBuffer());
    expect(body.equals(Buffer.from([1, 2, 3]))).toBe(true);
  });

  it("returns 404 for non-existent API routes", async () => {
    const res = await fetch(`${baseUrl}/api/nonexistent`);
    expect(res.status).toBe(404);
  });

  // Regression coverage for cloudflare/vinext#1338 — Pages Router edge
  // runtime API routes (`export const config = { runtime: 'edge' }`) must
  // execute and return the user's Web Response (200), not 500.
  //
  // Ported from Next.js: test/e2e/edge-pages-support/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/edge-pages-support/index.test.ts
  it("serves Pages Router edge runtime API routes (export const config = { runtime: 'edge' })", async () => {
    const res = await fetch(`${baseUrl}/api/edge-hello?a=b`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");

    const data = await res.json();
    expect(data).toEqual({
      hello: "world",
      query: { a: "b" },
    });
  });

  // Next.js's send-response drops NextResponse's internal
  // x-middleware-set-cookie copy and sends only Set-Cookie.
  it("sends only Set-Cookie for NextResponse cookies from an edge API route", async () => {
    const res = await fetch(`${baseUrl}/api/edge-next-response-cookie`);
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual(["edge-session=abc123; Path=/; HttpOnly"]);
    expect(res.headers.get("x-middleware-set-cookie")).toBeNull();
  });

  // Next.js's send-response appends the edge API route's cookies after the
  // ones middleware already put on the response.
  it("sends middleware cookies before edge API NextResponse cookies", async () => {
    const res = await fetch(`${baseUrl}/api/edge-next-response-cookie?mw=1`);
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual([
      "mw-edge=1; Path=/; HttpOnly",
      "edge-session=abc123; Path=/; HttpOnly",
    ]);
    expect(res.headers.get("x-middleware-set-cookie")).toBeNull();
  });

  // Ported from Next.js: test/e2e/middleware-general/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-general/test/index.test.ts
  it("passes middleware rewrite search params to Pages Router edge API nextUrl", async () => {
    const res = await fetch(`${baseUrl}/api/edge-search-params?a=b`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      a: "b",
      foo: "bar",
    });
  });

  // Ported from Next.js: test/e2e/edge-pages-support/index.test.ts and
  // packages/next/src/server/next-server.ts (`runEdgeFunction`).
  it("preserves the original pathname and adds route params for rewritten edge APIs", async () => {
    const res = await fetch(`${baseUrl}/edge-api-rewrite/id-1?a=b`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      pathname: "/edge-api-rewrite/id-1",
      query: {
        a: "b",
        foo: "bar",
        id: "id-1",
      },
    });
  });

  // Regression coverage for cloudflare/vinext#1338 — Pages Router OG image
  // routes using `next/og` ImageResponse with `runtime: 'edge'` must execute
  // and return image/png, not 404.
  //
  // Ported from Next.js: test/e2e/og-api/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/og-api/index.test.ts
  it("serves Pages Router OG image routes (next/og + edge runtime)", async () => {
    const res = await fetch(`${baseUrl}/api/og`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("image/png");
    const body = await res.blob();
    expect(body.size).toBeGreaterThan(0);
  });

  // --- Client Hydration ---

  it("includes hydration script for client-side rendering", async () => {
    const res = await fetch(`${baseUrl}/`);
    const html = await res.text();
    // Vite extracts inline module scripts into html-proxy modules.
    // The hydration script becomes a <script type="module" src="...html-proxy...">
    expect(html).toMatch(/html-proxy.*\.js/);
  });

  it("refreshes the dev hydration matcher after middleware config changes", async () => {
    const tmpRoot = await fsp.realpath(
      await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-matcher-edit-")),
    );
    const middlewareFile = path.join(tmpRoot, "middleware.ts");
    const previousSource = (matcher: string) => `import { NextResponse } from "next/server";
export function middleware() { return NextResponse.next(); }
export const config = { matcher: "${matcher}" };
`;
    try {
      await fsp.symlink(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(tmpRoot, "node_modules"),
        "junction",
      );
      await fsp.mkdir(path.join(tmpRoot, "pages"));
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "index.tsx"),
        "export default function Home() { return <p>home</p>; }\n",
      );
      await fsp.writeFile(middlewareFile, previousSource("/a"));
      const { server: devServer, baseUrl } = await startFixtureServer(tmpRoot);
      const wsSend = vi.spyOn(devServer.ws, "send");
      try {
        const readMatcher = async () => {
          const html = await fetch(baseUrl).then((response) => response.text());
          const nextData = html.match(
            /<script id="__NEXT_DATA__" type="application\/json"[^>]*>([\s\S]*?)<\/script>/,
          )?.[1];
          expect(nextData).toBeDefined();
          return JSON.parse(nextData!).__vinext.clientMiddlewareMatcher;
        };
        expect(await readMatcher()).toEqual(
          expect.arrayContaining([expect.objectContaining({ source: "/a" })]),
        );
        await fsp.writeFile(middlewareFile, previousSource("/b"));
        devServer.watcher.emit("change", middlewareFile);
        expect(wsSend).toHaveBeenCalledWith({ type: "full-reload" });
        expect(await readMatcher()).toEqual(
          expect.arrayContaining([expect.objectContaining({ source: "/b" })]),
        );
        // Atomic editor saves replace the file via unlink/add instead of change.
        wsSend.mockClear();
        await fsp.rm(middlewareFile);
        devServer.watcher.emit("unlink", middlewareFile);
        expect(wsSend).toHaveBeenCalledWith({ type: "full-reload" });
        wsSend.mockClear();
        await fsp.writeFile(middlewareFile, previousSource("/c"));
        devServer.watcher.emit("add", middlewareFile);
        expect(wsSend).toHaveBeenCalledWith({ type: "full-reload" });
        expect(await readMatcher()).toEqual(
          expect.arrayContaining([expect.objectContaining({ source: "/c" })]),
        );
      } finally {
        wsSend.mockRestore();
        await devServer.close();
      }
    } finally {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("refreshes dev page data classifications after edits and replacements", async () => {
    const tmpRoot = await fsp.realpath(
      await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-data-hmr-")),
    );
    // Served through a symlinked root: Vite watches the real path, so watcher
    // events name real paths and vinext must match them.
    const linkedRoot = `${tmpRoot}-link`;
    const pageFile = path.join(tmpRoot, "pages", "index.tsx");
    try {
      await fsp.symlink(tmpRoot, linkedRoot, "junction");
      await fsp.symlink(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(tmpRoot, "node_modules"),
        "junction",
      );
      await fsp.mkdir(path.dirname(pageFile));
      await fsp.writeFile(
        pageFile,
        "export const getServerSideProps = () => ({ props: {} });\nexport default function Home() { return <p>home</p>; }\n",
      );
      const { server: devServer, baseUrl } = await startFixtureServer(linkedRoot);
      const wsSend = vi.spyOn(devServer.ws, "send");
      const invalidateClientModule = vi.spyOn(
        devServer.environments.client.moduleGraph,
        "invalidateModule",
      );
      try {
        const readDataPatterns = async () => {
          const html = await fetch(baseUrl).then((response) => response.text());
          const nextData = JSON.parse(
            html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1] ?? "{}",
          );
          const proxyPath = getHtmlProxyScriptPath(html);
          expect(proxyPath).toBeDefined();
          const script = await fetch(new URL(proxyPath!, baseUrl)).then((response) =>
            response.text(),
          );
          return {
            gsp: nextData.gsp === true,
            gssp: nextData.gssp === true,
            ssg: script.match(/window\.__VINEXT_PAGES_SSG_PATTERNS__ = (\[[^;]*\]);/)?.[1],
            ssp: script.match(/window\.__VINEXT_PAGES_SSP_PATTERNS__ = (\[[^;]*\]);/)?.[1],
          };
        };
        expect(await readDataPatterns()).toEqual({
          gsp: false,
          gssp: true,
          ssg: "[]",
          ssp: '["/"]',
        });

        await fsp.writeFile(pageFile, "export default function Home() { return <p>home</p>; }\n");
        devServer.watcher.emit("change", pageFile);
        expect(wsSend).toHaveBeenCalledWith({ type: "full-reload" });
        expect(
          invalidateClientModule.mock.calls.some(([module]) =>
            module.id?.includes("?html-proxy&index="),
          ),
        ).toBe(true);
        await vi.waitFor(
          async () => {
            expect(await readDataPatterns()).toEqual({
              gsp: false,
              gssp: false,
              ssg: "[]",
              ssp: "[]",
            });
          },
          { timeout: 5000 },
        );

        await fsp.writeFile(
          pageFile,
          "export const getStaticProps = () => ({ props: {} });\nexport default function Home() { return <p>home</p>; }\n",
        );
        devServer.watcher.emit("change", pageFile);
        expect(wsSend).toHaveBeenCalledWith({ type: "full-reload" });
        await vi.waitFor(
          async () => {
            expect(await readDataPatterns()).toEqual({
              gsp: true,
              gssp: false,
              ssg: '["/"]',
              ssp: "[]",
            });
          },
          { timeout: 5000 },
        );

        await fsp.rm(pageFile);
        devServer.watcher.emit("unlink", pageFile);
        await fsp.writeFile(pageFile, "export default function Home() { return <p>new</p>; }\n");
        devServer.watcher.emit("add", pageFile);
        await vi.waitFor(
          async () => {
            expect(await readDataPatterns()).toEqual({
              gsp: false,
              gssp: false,
              ssg: "[]",
              ssp: "[]",
            });
          },
          { timeout: 5000 },
        );
      } finally {
        invalidateClientModule.mockRestore();
        wsSend.mockRestore();
        await devServer.close();
      }
    } finally {
      await fsp.rm(linkedRoot, { force: true });
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("does not link other pages into the initial hydration HMR proxy", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-hmr-deps-"));
    try {
      await fsp.symlink(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(tmpRoot, "node_modules"),
        "junction",
      );
      await fsp.mkdir(path.join(tmpRoot, "pages"));
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "index.tsx"),
        "export default function Home() { return <p>home</p>; }\n",
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "neighbor.tsx"),
        "export default function Neighbor() { return <p>neighbor</p>; }\n",
      );
      const { server: devServer, baseUrl } = await startFixtureServer(tmpRoot);
      try {
        const html = await fetch(baseUrl).then((response) => response.text());
        const proxyPath = getHtmlProxyScriptPath(html);
        expect(proxyPath).toBeDefined();
        await fetch(new URL(proxyPath!, baseUrl));
        const proxyModule = [
          ...devServer.environments.client.moduleGraph.idToModuleMap.values(),
        ].find((module) => module.id?.includes("?html-proxy&index="));
        expect(proxyModule).toBeDefined();
        expect([...proxyModule!.importedModules].map((module) => module.url)).not.toContain(
          "/pages/neighbor.tsx",
        );
      } finally {
        await devServer.close();
      }
    } finally {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  // --- Catch-all Routes ---

  it("renders catch-all routes with multiple segments", async () => {
    const res = await fetch(`${baseUrl}/docs/getting-started/install`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toContain("Docs");
    expect(html).toMatch(/Path:\s*(<!--\s*-->)?\s*getting-started\/install/);
  });

  // Next.js parity: dynamic page files remain route candidates even when the
  // requested segment contains a dot; static filesystem outputs are checked as
  // their own output types in router-utils/filesystem.ts.
  it("renders dotted dynamic page segments in dev", async () => {
    const res = await fetch(`${baseUrl}/docs/release/v1.2`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toContain("Docs");
    expect(html).toMatch(/Path:\s*(<!--\s*-->)?\s*release\/v1\.2/);
  });

  it("renders catch-all routes with single segment", async () => {
    const res = await fetch(`${baseUrl}/docs/intro`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toMatch(/Path:\s*(<!--\s*-->)?\s*intro/);
  });

  // --- Hyphenated param names (issue #71) ---

  it("renders optional catch-all with hyphenated param name [[...sign-up]]", async () => {
    const res = await fetch(`${baseUrl}/sign-up`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toContain("Sign Up");
    expect(html).toContain('data-testid="sign-up-page"');
    expect(html).toMatch(/Segments:.*0/);
    expect(html).toContain("(root)");
  });

  it("renders hyphenated optional catch-all with segments", async () => {
    const res = await fetch(`${baseUrl}/sign-up/step/2`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toContain("Sign Up");
    expect(html).toMatch(/Segments:.*2/);
  });

  // --- Hydration ---

  // --- next.config.js ---

  it("applies redirects from next.config.js", async () => {
    const res = await fetch(`${baseUrl}/old-about`, { redirect: "manual" });
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("/about");
  });

  it("answers a next.config.js redirect with its statusCode", async () => {
    const res = await fetch(`${baseUrl}/status-code-redirect`, { redirect: "manual" });
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("/about");
  });

  // Ported from Next.js:
  // test/e2e/app-dir/rewrites-redirects/rewrites-redirects.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/rewrites-redirects/rewrites-redirects.test.ts
  // and
  // test/e2e/middleware-rewrites/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-rewrites/test/index.test.ts
  it("applies next.config.js headers using the pre-middleware pathname after a rewrite in dev", async () => {
    const res = await fetch(`${baseUrl}/headers-before-middleware-rewrite`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-rewrite-source-header")).toBe("1");
    const html = await res.text();
    expect(html).toContain("Server-Side Rendered");
  });

  // Ported from Next.js:
  // test/e2e/app-dir/rewrites-redirects/rewrites-redirects.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/rewrites-redirects/rewrites-redirects.test.ts
  // and
  // test/e2e/middleware-rewrites/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-rewrites/test/index.test.ts
  it("applies next.config.js redirects before middleware rewrites in dev", async () => {
    const res = await fetch(`${baseUrl}/redirect-before-middleware-rewrite`, {
      redirect: "manual",
    });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/about");
  });

  // Ported from Next.js:
  // test/e2e/app-dir/rewrites-redirects/rewrites-redirects.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/rewrites-redirects/rewrites-redirects.test.ts
  it("applies next.config.js redirects before middleware responses in dev", async () => {
    const res = await fetch(`${baseUrl}/redirect-before-middleware-response`, {
      redirect: "manual",
    });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/about");
  });

  it("applies redirects with repeated dynamic params in the destination", async () => {
    const res = await fetch(`${baseUrl}/repeat-redirect/hello`, { redirect: "manual" });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("/docs/hello/hello");
  });

  it("applies custom headers from next.config.js", async () => {
    const res = await fetch(`${baseUrl}/api/hello`);
    expect(res.headers.get("x-custom-header")).toBe("vinext");
  });

  // Ported from PR #47 by @ibruno
  it("applies has/missing conditions for next.config.js headers", async () => {
    const guestRes = await fetch(`${baseUrl}/about`);
    expect(guestRes.status).toBe(200);
    expect(guestRes.headers.get("x-guest-only-header")).toBe("1");
    expect(guestRes.headers.get("x-auth-only-header")).toBeNull();

    const authRes = await fetch(`${baseUrl}/about`, {
      headers: { Cookie: "logged-in=1" },
    });
    expect(authRes.status).toBe(200);
    expect(authRes.headers.get("x-auth-only-header")).toBe("1");
    expect(authRes.headers.get("x-guest-only-header")).toBeNull();
  });

  it("applies beforeFiles rewrites from next.config.js", async () => {
    const res = await fetch(`${baseUrl}/before-rewrite`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("About");
  });

  it("applies rewrites with repeated dynamic params in the destination", async () => {
    const res = await fetch(`${baseUrl}/repeat-rewrite/hello`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("hello/hello");
  });

  it("applies afterFiles rewrites from next.config.js", async () => {
    const res = await fetch(`${baseUrl}/after-rewrite`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("About");
  });

  it("does not let afterFiles rewrites override static page routes in dev", async () => {
    const res = await fetch(`${baseUrl}/nav-test`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Navigation Test");
    expect(html).not.toContain("This is the about page.");
  });

  it("applies fallback rewrites from next.config.js", async () => {
    const res = await fetch(`${baseUrl}/fallback-rewrite`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("About");
  });

  // ── Config sources see unreserved escapes canonicalized ──
  // `%61`, `%62` and `%6F` are RFC 3986 unreserved characters, decoded at the
  // request boundary so an encoded alias cannot skip a rule its decoded
  // spelling takes. Reserved escapes keep their raw identity.

  it("matches a percent-encoded unreserved redirect source alias (dev)", async () => {
    const res = await fetch(`${baseUrl}/%6Fld-%61bout`, { redirect: "manual" });
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toContain("/about");
  });

  it("matches a percent-encoded unreserved header source alias (dev)", async () => {
    const res = await fetch(`${baseUrl}/%61pi/hello`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-custom-header")).toBe("vinext");
  });

  it("matches a percent-encoded unreserved rewrite source alias (dev)", async () => {
    const res = await fetch(`${baseUrl}/%62efore-rewrite`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("About");
  });

  // --- getStaticPaths ---

  it("renders pages with getStaticPaths + getStaticProps", async () => {
    const res = await fetch(`${baseUrl}/blog/hello-world`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toContain("Hello World");
    expect(html).toContain("Blog post slug:");
    expect(html).toMatch(/slug:\s*(<!--\s*-->)?\s*hello-world/);
  });

  it("returns 404 for paths not in getStaticPaths when fallback is false", async () => {
    const res = await fetch(`${baseUrl}/blog/nonexistent-post`);
    expect(res.status).toBe(404);

    const html = await res.text();
    const nextDataMatch = html.match(
      /<script id="__NEXT_DATA__" type="application\/json"(?: nonce="[^"]+")?>([\s\S]*?)<\/script>/,
    );
    expect(nextDataMatch).toBeTruthy();
    expect(JSON.parse(nextDataMatch![1]!)).not.toHaveProperty("notFoundSrcPage");
  });

  it("marks middleware-backed error documents for initial history state", async () => {
    const res = await fetch(`${baseUrl}/missing-middleware-error`);
    expect(res.status).toBe(404);
    const html = await res.text();
    const nextData = JSON.parse(
      html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1] ?? "{}",
    );
    expect(nextData.__vinext.hasMiddleware).toBe(true);
    expect(nextData.__vinext.clientMiddlewareMatcher).toBeDefined();
  });

  it("renders an empty optional catch-all path from getStaticPaths in dev", async () => {
    const res = await fetch(`${baseUrl}/catchall-optional`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toMatch(/Catch all: \[(?:<!-- -->)?\]/);
  });

  it("requires mixed route params while accepting an empty optional catch-all in dev", async () => {
    const res = await fetch(`${baseUrl}/mixed-catchall/guides`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toContain("Category:");
    expect(html).toContain("guides");
    expect(html).toMatch(/Slug: \[(?:<!-- -->)?\]/);

    const unlistedRes = await fetch(`${baseUrl}/mixed-catchall/unlisted`);
    expect(unlistedRes.status).toBe(404);
  });

  // Ported from Next.js: test/e2e/dynamic-optional-routing-root-static-paths
  // https://github.com/vercel/next.js/blob/canary/test/e2e/dynamic-optional-routing-root-static-paths/dynamic-optional-routing-root-static-paths.test.ts
  // A root-level optional catch-all
  // `pages/[[...markdownPath]].js` whose getStaticPaths emits the empty-params
  // entry `{ markdownPath: [] }` must serve the root `/` (HTML) and its
  // `/_next/data/<id>/index.json` endpoint, not 404. This is the react.dev
  // shape; the existing optional catch-all test only covers a non-root subpath.
  it("serves the root / for an optional catch-all root with empty params (dev)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-optional-catchall-root-"));
    writeOptionalCatchAllRootFixture(tmpDir);

    let tempServer: ViteDevServer | undefined;
    try {
      const started = await startFixtureServer(tmpDir);
      tempServer = started.server;

      // Dev renders the root `/` HTML with empty params.
      const rootRes = await fetch(`${started.baseUrl}/`);
      expect(rootRes.status).toBe(200);
      const rootHtml = await rootRes.text();
      expect(rootHtml).toMatch(/Path: \[(?:<!-- -->)?\]/);

      // The `_next/data/<id>/index.json` endpoint serves the root data.
      const dataRes = await fetch(`${started.baseUrl}/_next/data/test-build-id/index.json`);
      expect(dataRes.status).toBe(200);
      const data = (await dataRes.json()) as { pageProps: { markdownPath: string[] } };
      expect(data.pageProps.markdownPath).toEqual([]);

      // A non-root concrete path still works (proves the root case is specific).
      const learnRes = await fetch(`${started.baseUrl}/learn`);
      expect(learnRes.status).toBe(200);
      expect(await learnRes.text()).toMatch(/Path: \[(?:<!-- -->)?learn(?:<!-- -->)?\]/);

      // An unlisted path with fallback:false is still a 404.
      const unlistedRes = await fetch(`${started.baseUrl}/unlisted-path`);
      expect(unlistedRes.status).toBe(404);
    } finally {
      await tempServer?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("renders pre-listed paths with getStaticPaths fallback: blocking", async () => {
    const res = await fetch(`${baseUrl}/articles/1`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("First Article");
    expect(html).toMatch(/Article ID:\s*(<!--\s*-->)?\s*1/);
  });

  it("renders unlisted paths with getStaticPaths fallback: blocking (on-demand SSR)", async () => {
    // Article 99 is not in getStaticPaths but fallback: blocking allows rendering
    const res = await fetch(`${baseUrl}/articles/99`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Article 99");
    expect(html).toMatch(/Article ID:\s*(<!--\s*-->)?\s*99/);
  });

  // --- next/dynamic ---

  it("renders dynamically imported components during SSR", async () => {
    const res = await fetch(`${baseUrl}/dynamic-page`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toContain("Dynamic Import Page");
    // The heavy component should be rendered server-side (ssr: true by default)
    expect(html).toContain("Heavy Component");
    expect(html).toContain("Loaded dynamically");
  });

  // Issue #3718 only changes the App Router: a Pages dynamic() without a
  // loading option keeps its Suspense boundary on the server, matching the
  // boundary the hydrating client renders. This differs from Next.js on
  // purpose until Pages parity lands: Next's Pages next/dynamic
  // (react-loadable) preloads before SSR and renders no boundary.
  it("keeps the Suspense boundary for dynamic() without loading during SSR", async () => {
    const res = await fetch(`${baseUrl}/dynamic-no-loading`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toMatch(/<!--\$\??-->/);
    expect(html).toContain("Loaded without loading option");
  });

  // --- Hydration ---

  // --- next/config ---

  it("renders pages that use next/config getConfig()", async () => {
    const res = await fetch(`${baseUrl}/config-test`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Config Test");
    // publicRuntimeConfig is empty by default, so it should show the fallback
    // React SSR inserts <!-- --> between text and expressions
    expect(html).toMatch(/App:.*default-app/);
  });

  // --- next/script ---

  it("renders Script with beforeInteractive strategy as <script> tag in SSR", async () => {
    const res = await fetch(`${baseUrl}/script-test`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Script Test");
    expect(html).toContain("Page with scripts");
    // beforeInteractive should render a <script> tag in the SSR output
    expect(html).toContain('src="https://example.com/analytics.js"');
  });

  // --- next/server ---

  it("resolves next/server imports in API routes", async () => {
    const res = await fetch(`${baseUrl}/api/middleware-test`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toEqual({ ok: true, message: "middleware-test works" });
  });

  // --- Middleware ---

  it("middleware adds custom headers to responses", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-custom-middleware")).toBe("active");
  });

  it("middleware redirects /old-page to /about", async () => {
    const res = await fetch(`${baseUrl}/old-page`, { redirect: "manual" });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/about");
  });

  // Regression for #1331: after a middleware rewrite, the rewrite target
  // must go through full route resolution where static routes win over
  // dynamic catch-alls. Without the fix the `[id]` dynamic page captures
  // the rewrite target and renders "Dynamic route" with id="rewrite-me".
  it("middleware rewrite to / resolves to static index over [id] dynamic route (dev)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-mw-rewrite-priority-dev-"));
    writeMiddlewareRewritePriorityFixture(tmpDir);

    let tempServer: ViteDevServer | undefined;
    try {
      const started = await startFixtureServer(tmpDir);
      tempServer = started.server;

      const res = await fetch(`${started.baseUrl}/rewrite-me/`);
      expect(res.status).toBe(200);
      const html = await res.text();
      // `id="home"` is unique to `pages/index.tsx`; ssr-page also says
      // "Hello World" so this disambiguates that the index rendered.
      expect(html).toContain('id="home"');
      expect(html).toContain("Hello World");
      expect(html).not.toContain("Dynamic route");
    } finally {
      await tempServer?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("middleware rewrite to /about resolves to static about over [id] dynamic route (dev)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-mw-rewrite-priority-dev-about-"));
    writeMiddlewareRewritePriorityFixture(tmpDir);

    let tempServer: ViteDevServer | undefined;
    try {
      const started = await startFixtureServer(tmpDir);
      tempServer = started.server;

      const res = await fetch(`${started.baseUrl}/rewrite-to-about/`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("About Page");
      expect(html).not.toContain("Dynamic route");
    } finally {
      await tempServer?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Regression for #1331: next.config.js rewrites with `trailingSlash: true`
  // and a `[id].tsx` dynamic root catch — the `[id]` route is also matched
  // by the rewrite source, so afterFiles rewrites must still be considered
  // (the matched route is dynamic), and the rewrite target must resolve to
  // the static page, not back into `[id]`.
  it("config afterFiles rewrite target resolves static page over [id] dynamic root (dev)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-mw-rewrite-priority-dev-cfg-"));
    writeMiddlewareRewritePriorityFixture(tmpDir);

    let tempServer: ViteDevServer | undefined;
    try {
      const started = await startFixtureServer(tmpDir);
      tempServer = started.server;

      const res = await fetch(`${started.baseUrl}/rewrite-1/`);
      expect(res.status).toBe(200);
      const html = await res.text();
      // `id="ssr"` only lives on the rewrite target (`pages/ssr-page.tsx`) —
      // `pages/index.tsx` also says "Hello World" so this disambiguates that
      // the rewrite target is what rendered.
      expect(html).toContain('id="ssr"');
      expect(html).toContain("Hello World");
      expect(html).not.toContain("Dynamic route");
    } finally {
      await tempServer?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("middleware rewrites /rewritten to /ssr", async () => {
    const res = await fetch(`${baseUrl}/rewritten`);
    expect(res.status).toBe(200);
    const html = await res.text();
    // Should get the SSR page content (rewritten from /rewritten to /ssr)
    expect(html).toContain("Server-Side Rendered");
  });

  // Ported from Next.js:
  // test/e2e/getserversideprops/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/getserversideprops/test/index.test.ts
  it("passes original req.url, query, asPath, and resolvedUrl through _app.getInitialProps on GSSP pages", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-gssp-app-context-dev-"));
    writeGsspAppInitialPropsContextFixture(tmpDir);

    let tempServer: Awaited<ReturnType<typeof startFixtureServer>>["server"] | undefined;
    try {
      const started = await startFixtureServer(tmpDir);
      tempServer = started.server;
      const fixtureUrl = started.baseUrl;

      const dynamicRes = await fetch(`${fixtureUrl}/blog/post-1`);
      expect(dynamicRes.status).toBe(200);
      const dynamicHtml = await dynamicRes.text();
      const elementText = (html: string, id: string) => {
        const match = html.match(new RegExp(`<[^>]+id="${id}"[^>]*>(.*?)</[^>]+>`));
        expect(match).not.toBeNull();
        return match?.[1]?.replaceAll("&quot;", '"') ?? "";
      };
      const expectElementText = (html: string, id: string, expected: string) => {
        expect(elementText(html, id)).toBe(expected);
      };
      const expectElementJson = (html: string, id: string, expected: unknown) => {
        expect(JSON.parse(elementText(html, id))).toEqual(expected);
      };
      expect(dynamicHtml).toMatch(/Post:\s*(<!--\s*-->)?\s*post-1/);
      expectElementJson(dynamicHtml, "params", { post: "post-1" });
      expectElementJson(dynamicHtml, "query", { post: "post-1" });
      expectElementJson(dynamicHtml, "app-query", { post: "post-1" });
      expectElementText(dynamicHtml, "app-url", "/blog/post-1");
      expectElementText(dynamicHtml, "app-router-pathname", "/blog/[post]");
      expectElementText(dynamicHtml, "app-router-route", "/blog/[post]");
      expectElementText(dynamicHtml, "app-router-route-tag", "_blog_[post]");
      expectElementText(dynamicHtml, "resolved-url", "/blog/post-1");
      expectElementText(dynamicHtml, "as-path", "/blog/post-1");
      const dynamicNextDataMatch = dynamicHtml.match(
        /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
      );
      expect(dynamicNextDataMatch).toBeTruthy();
      const dynamicNextData = JSON.parse(dynamicNextDataMatch![1]!);
      expect(dynamicNextData.props.__N_SSP).toBe(true);
      expect(dynamicNextData.props.appProps).toEqual({
        url: "/blog/post-1",
        query: { post: "post-1" },
        asPath: "/blog/post-1",
        pathname: "/blog/[post]",
        route: "/blog/[post]",
        routeTag: "_blog_[post]",
      });

      const dataRes = await fetch(
        `${fixtureUrl}/_next/data/test-build-id/blog/post-1.json?hello=world`,
      );
      expect(dataRes.status).toBe(200);
      const data = await dataRes.json();
      expect(data.pageProps.resolvedUrl).toEqual("/blog/post-1?hello=world");
      expect(data.__N_SSP).toBe(true);
      expect(data.appProps).toEqual({
        url: "/_next/data/test-build-id/blog/post-1.json?hello=world",
        query: { post: "post-1", hello: "world" },
        asPath: "/blog/post-1?hello=world",
        pathname: "/blog/[post]",
        route: "/blog/[post]",
        routeTag: "_blog_[post]",
      });

      const queryRes = await fetch(`${fixtureUrl}/something?hello=world`);
      expect(queryRes.status).toBe(200);
      const queryHtml = await queryRes.text();
      expect(queryHtml).toMatch(/hello:\s*(<!--\s*-->)?\s*world/);
      expectElementJson(queryHtml, "params", {});
      expectElementJson(queryHtml, "initial-query", { hello: "world" });
      expectElementJson(queryHtml, "query", { hello: "world" });
      expectElementJson(queryHtml, "app-query", { hello: "world" });
      expectElementText(queryHtml, "app-url", "/something?hello=world");
      expectElementText(queryHtml, "resolved-url", "/something?hello=world");
      expectElementText(queryHtml, "as-path", "/something?hello=world");

      const rewriteRes = await fetch(`${fixtureUrl}/blog-post-2`);
      expect(rewriteRes.status).toBe(200);
      const rewriteHtml = await rewriteRes.text();
      expectElementText(rewriteHtml, "app-url", "/blog-post-2");
      expectElementJson(rewriteHtml, "app-query", { post: "post-2", hello: "world" });
      expectElementText(rewriteHtml, "resolved-url", "/blog/post-2");
      expectElementText(rewriteHtml, "as-path", "/blog-post-2");

      const rewriteParamRes = await fetch(`${fixtureUrl}/blog-post-3`);
      expect(rewriteParamRes.status).toBe(200);
      const rewriteParamHtml = await rewriteParamRes.text();
      expectElementText(rewriteParamHtml, "app-url", "/blog-post-3");
      expectElementJson(rewriteParamHtml, "app-query", {
        post: "post-3",
        param: "post-3",
      });
      expectElementText(rewriteParamHtml, "resolved-url", "/blog/post-3");
      expectElementText(rewriteParamHtml, "as-path", "/blog-post-3");

      const sourceRewriteRes = await fetch(`${fixtureUrl}/rewrite-source/foo`);
      expect(sourceRewriteRes.status).toBe(200);
      const sourceRewriteHtml = await sourceRewriteRes.text();
      expect(sourceRewriteHtml).toContain("<h1>rewrite-target</h1>");
      expect(sourceRewriteHtml).toContain('<p id="as-path">/rewrite-source/foo</p>');
      expect(sourceRewriteHtml).toContain('<p id="req-url">/rewrite-source/foo</p>');
    } finally {
      await tempServer?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Regression for cloudflare/vinext#1471: when a query value itself contains
  // a query string (e.g. `?href=/about?hello=world`), the embedded `?hello=world`
  // is part of the `href` value per RFC 3986 — only the first `?` separates the
  // path from the query string. `getServerSideProps({ query })` must surface
  // the full value so `<Link href={query.href}>` renders the complete target.
  // Mirrors `test/e2e/trailing-slashes/pages/linker.js` from the Next.js suite.
  it("Pages Router Link preserves an embedded query string in the href prop", async () => {
    const res = await fetch(`${baseUrl}/linker?href=/about?hello=world`);
    expect(res.status).toBe(200);
    const html = await res.text();
    // The rendered link target must include the embedded `?hello=world`. The
    // anchor uses `id="link"` to match Next.js's linker fixture; the literal
    // anchor href is what `<Link>` resolves through normalizePathTrailingSlash
    // and withBasePath. With trailingSlash:false and no basePath this is the
    // exact source string.
    expect(html).toContain('href="/about?hello=world"');
  });

  it("Pages Router Link strips trailing slash before an embedded query string", async () => {
    const res = await fetch(`${baseUrl}/linker?href=/about/?hello=world`);
    expect(res.status).toBe(200);
    const html = await res.text();
    // trailingSlash defaults to false — `/about/?hello=world` collapses to
    // `/about?hello=world` while preserving the query.
    expect(html).toContain('href="/about?hello=world"');
  });

  // Ported from Next.js: test/e2e/edge-pages-support/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/edge-pages-support/index.test.ts
  // Closes cloudflare/vinext#1342: original query params must survive a
  // middleware rewrite. Next.js merges via
  // Object.assign(parsedUrl.query, rewrittenParsedUrl.query) — original first,
  // rewrite-target overrides on key conflicts.
  it("middleware rewrite preserves original query params to getServerSideProps", async () => {
    const res = await fetch(`${baseUrl}/mw-rewrite-query?hello=world`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("SSR Query");
    const nextDataMatch = html.match(
      /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
    );
    expect(nextDataMatch).toBeTruthy();
    const nextData = JSON.parse(nextDataMatch![1]!);
    expect(nextData.props.pageProps.query).toMatchObject({ hello: "world" });
  });

  it("middleware rewrite to a dynamic route merges original query with route params", async () => {
    const res = await fetch(`${baseUrl}/mw-rewrite-dynamic-query?hello=world`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/Post:\s*(<!--\s*-->)?\s*first/);
    const nextDataMatch = html.match(
      /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
    );
    expect(nextDataMatch).toBeTruthy();
    const nextData = JSON.parse(nextDataMatch![1]!);
    expect(nextData.props.pageProps.query).toMatchObject({ id: "first", hello: "world" });
  });

  it("middleware rewrite with target-side query lets rewrite-target win on key conflicts", async () => {
    // Original ?hello=world, rewrite target is /ssr-query?hello=from-rewrite —
    // rewrite-target query should win, matching Next.js Object.assign semantics.
    const res = await fetch(`${baseUrl}/mw-rewrite-merge-query?hello=world&other=keep`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const nextDataMatch = html.match(
      /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
    );
    expect(nextDataMatch).toBeTruthy();
    const nextData = JSON.parse(nextDataMatch![1]!);
    expect(nextData.props.pageProps.query).toMatchObject({
      hello: "from-rewrite",
      other: "keep",
    });
  });

  it("middleware rewrite without any original query still renders correctly", async () => {
    const res = await fetch(`${baseUrl}/mw-rewrite-query`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("SSR Query");
    const nextDataMatch = html.match(
      /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
    );
    expect(nextDataMatch).toBeTruthy();
    const nextData = JSON.parse(nextDataMatch![1]!);
    expect(nextData.props.pageProps.query).toEqual({});
  });

  // Regression for cloudflare/vinext#1342: middleware that explicitly deletes
  // search params from `request.nextUrl` and rewrites to it must observe only
  // the keys it kept — vinext must NOT silently re-merge the original query.
  // Ported from Next.js: test/e2e/middleware-rewrites/test/index.test.ts
  // ("should clear query parameters")
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-rewrites/test/index.test.ts
  it("middleware rewrite respects searchParams.delete on the rewrite-target URL", async () => {
    const res = await fetch(`${baseUrl}/mw-clear-query-params?a=1&b=2&foo=bar&allowed=kept`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const nextDataMatch = html.match(
      /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
    );
    expect(nextDataMatch).toBeTruthy();
    const nextData = JSON.parse(nextDataMatch![1]!);
    expect(nextData.props.pageProps.query).toEqual({ allowed: "kept" });
  });

  it("middleware blocks /blocked with 403", async () => {
    const res = await fetch(`${baseUrl}/blocked`);
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(text).toContain("Access Denied");
  });

  it("middleware custom response preserves binary body", async () => {
    const res = await fetch(`${baseUrl}/binary-response`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    const buf = new Uint8Array(await res.arrayBuffer());
    // PNG magic bytes
    expect(buf[0]).toBe(0x89);
    expect(buf[1]).toBe(0x50); // P
    expect(buf[2]).toBe(0x4e); // N
    expect(buf[3]).toBe(0x47); // G
  });

  it("middleware custom response preserves multiple Set-Cookie headers", async () => {
    const res = await fetch(`${baseUrl}/multi-cookie-response`);
    expect(res.status).toBe(200);
    const setCookies = res.headers.getSetCookie();
    expect(setCookies).toContain("a=1; Path=/");
    expect(setCookies).toContain("b=2; Path=/");
    expect(setCookies).toContain("c=3; Path=/");
  });

  it("object-form matcher requires has and missing conditions", async () => {
    const noHeaderRes = await fetch(`${baseUrl}/mw-object-gated`);
    expect(noHeaderRes.status).toBe(200);
    expect(noHeaderRes.headers.get("x-custom-middleware")).toBeNull();

    const blockedRes = await fetch(`${baseUrl}/mw-object-gated`, {
      headers: {
        "x-mw-allow": "1",
        Cookie: "mw-blocked=1",
      },
    });
    expect(blockedRes.status).toBe(200);
    expect(blockedRes.headers.get("x-custom-middleware")).toBeNull();

    const allowedRes = await fetch(`${baseUrl}/mw-object-gated`, {
      headers: { "x-mw-allow": "1" },
    });
    expect(allowedRes.status).toBe(200);
    expect(allowedRes.headers.get("x-custom-middleware")).toBe("active");
  });

  it("middleware request header overrides can delete credential headers before page handling", async () => {
    // Ported from Next.js: test/e2e/middleware-request-header-overrides/test/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-request-header-overrides/test/index.test.ts
    const res = await fetch(`${baseUrl}/header-override-delete`, {
      headers: {
        authorization: "Bearer secret",
        cookie: "a=1; b=2",
      },
    });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="authorization">null<');
    expect(html).toContain('id="cookie">null<');
    expect(html).toContain('id="middleware-header">hello-from-middleware<');
  });

  // Next.js re-adds the request's flight headers after middleware's
  // request-header override (server/web/adapter.ts: "Flight headers are not
  // overridable / removable so they are applied at the end").
  it("middleware request header overrides keep the request's flight headers", async () => {
    const res = await fetch(`${baseUrl}/flight-header-override`, {
      headers: { RSC: "1", "Next-Router-Prefetch": "1" },
    });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="rsc">1<');
    expect(html).toContain('id="prefetch">1<');
    expect(html).toContain('id="middleware-header">rebuilt<');
  });

  // --- Hydration ---

  it("hydration proxy script is fetchable", async () => {
    // Fetch the index page, find the proxy script URL, fetch it,
    // and verify it contains our hydration code
    const res = await fetch(`${baseUrl}/`);
    const html = await res.text();
    const proxyPath = getHtmlProxyScriptPath(html);
    expect(proxyPath).toBeTruthy();

    const scriptRes = await fetch(`${baseUrl}${proxyPath}`);
    expect(scriptRes.status).toBe(200);
    const scriptContent = await scriptRes.text();
    // The proxy module should contain our hydration imports
    expect(scriptContent).toContain("hydrateRoot");
    expect(scriptContent).toContain("__NEXT_DATA__");
  });

  it("renders Suspense + React.lazy content via streaming SSR", async () => {
    // With progressive streaming SSR (onShellReady), if the Suspense
    // content resolves before the shell finishes, React inlines it
    // directly (no fallback in the wire HTML). If it resolves after,
    // the fallback appears with streaming replacement scripts.
    // Our lazy component resolves synchronously in tests.
    const res = await fetch(`${baseUrl}/suspense-test`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Suspense Test");
    // The lazy component's content should be in the response
    expect(html).toContain("Hello from lazy component");
  });

  // --- getStaticPaths tests ---

  it("renders blog post with getStaticPaths fallback: false for listed path", async () => {
    const res = await fetch(`${baseUrl}/blog/hello-world`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Hello World");
    expect(html).toMatch(/Blog post slug:.*hello-world/);
  });

  it("returns 404 for unlisted path with getStaticPaths fallback: false", async () => {
    const res = await fetch(`${baseUrl}/blog/nonexistent`);
    expect(res.status).toBe(404);
  });

  it("renders article with getStaticPaths fallback: 'blocking' for listed path", async () => {
    const res = await fetch(`${baseUrl}/articles/1`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("First Article");
    expect(html).toMatch(/Article ID:.*1/);
  });

  it("SSR renders unlisted path with getStaticPaths fallback: 'blocking'", async () => {
    const res = await fetch(`${baseUrl}/articles/99`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/Article\s*(<!-- -->)?\s*99/);
    expect(html).toMatch(/Article ID:.*99/);
  });

  it("renders product with getStaticPaths fallback: true for listed path", async () => {
    const res = await fetch(`${baseUrl}/products/widget`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Super Widget");
    expect(html).toMatch(/Product ID:.*widget/);
    expect(html).toMatch(/isFallback:.*false/);
  });

  it("renders fallback shell for unlisted path with getStaticPaths fallback: true", async () => {
    // Next.js parity: when `fallback: true` and the path isn't pre-rendered,
    // skip getStaticProps, render with `useRouter().isFallback === true`, and
    // ship a loading shell that the client later swaps for the full data.
    // See: .nextjs-ref/packages/next/src/server/render.tsx — `if (isSSG && !isFallback)`.
    const res = await fetch(`${baseUrl}/products/unknown`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-nextjs-cache")).toBe("MISS");
    expect(res.headers.get("x-vinext-cache")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain("Loading product...");
    // The full-content branch must NOT render — getStaticProps was skipped.
    expect(html).not.toMatch(/Product ID:.*unknown/);
    const match = html.match(
      /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
    );
    expect(match).toBeTruthy();
    const nextData = JSON.parse(match![1]);
    expect(nextData.isFallback).toBe(true);
    // Empty pageProps on the fallback shell — client fetches them later.
    expect(nextData.props).toEqual({ pageProps: {} });
  });

  it("resolves real props for the data URL of an unlisted fallback: true path", async () => {
    // Counterpart to the fallback-shell test: the page HTML ships empty props,
    // but the client follows up with `/_next/data/<buildId>/products/unknown.json`
    // to fetch the actual props. That request must invoke getStaticProps.
    const res = await fetch(`${baseUrl}/_next/data/test-build-id/products/unknown.json`, {
      headers: { "x-nextjs-data": "1" },
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.pageProps).toMatchObject({ pid: "unknown" });
  });

  it("does not persist fallback data hydration in dev", async () => {
    const slug = `hydrated-${Math.random().toString(36).slice(2)}`;
    const initialRes = await fetch(`${baseUrl}/products/${slug}`);
    expect(await initialRes.text()).toContain("Loading product...");

    const dataRes = await fetch(`${baseUrl}/_next/data/test-build-id/products/${slug}.json`, {
      headers: { "x-nextjs-data": "1" },
    });
    expect(dataRes.status).toBe(200);

    const finalRes = await fetch(`${baseUrl}/products/${slug}`);
    expect(finalRes.headers.get("x-nextjs-cache")).toBe("MISS");
    expect(finalRes.headers.get("x-vinext-cache")).toBeNull();
    expect(finalRes.headers.get("cache-control")).toBe("no-store");
    const finalHtml = await finalRes.text();
    expect(finalHtml).toContain("Loading product...");
  });

  // Refs #1543: bot/crawler requests must bypass the `fallback: true` loading
  // shell and synchronously render real content so crawlers index the page,
  // not `Loading...`. Mirrors Next.js's bot check in
  // `.nextjs-ref/packages/next/src/server/route-modules/pages/pages-handler.ts`
  // and the Next.js e2e regression test
  // `.nextjs-ref/test/e2e/prerender-crawler.test.ts`.
  it("renders synchronously (not the fallback shell) for crawler UAs on unlisted fallback: true paths", async () => {
    const userAgents = [
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      "Mozilla/5.0 (compatible; Bingbot/2.0; +http://www.bing.com/bingbot.htm)",
      "DuckDuckBot/1.0; (+http://duckduckgo.com/duckduckbot.html)",
      "Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)",
      "facebookexternalhit/1.0 (+http://www.facebook.com/externalhit_uatext.php)",
    ];
    for (const userAgent of userAgents) {
      const slug = `bot-slug-${Math.random().toString(36).slice(2)}`;
      const res = await fetch(`${baseUrl}/products/${slug}`, {
        headers: { "user-agent": userAgent },
      });
      expect(res.status, `UA: ${userAgent}`).toBe(200);
      const html = await res.text();
      // Bot should see the real rendered page, not the loading shell.
      expect(html, `UA: ${userAgent}`).not.toContain("Loading product...");
      expect(html, `UA: ${userAgent}`).toMatch(new RegExp(`Product ID:.*${slug}`));
      const match = html.match(
        /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
      );
      expect(match, `UA: ${userAgent}`).toBeTruthy();
      const nextData = JSON.parse(match![1]);
      expect(nextData.isFallback, `UA: ${userAgent}`).toBe(false);
      expect(nextData.props.pageProps).toMatchObject({ pid: slug });
    }
  });

  it("still ships the fallback shell for normal browser UAs on unlisted fallback: true paths", async () => {
    // Counterpart of the crawler test — the bot-flip must not catch real
    // browsers. Plain Chrome UA should still receive the loading shell.
    const res = await fetch(`${baseUrl}/products/non-bot-slug`, {
      headers: {
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/93.0.4577.82 Safari/537.36",
      },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Loading product...");
    const match = html.match(
      /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
    );
    expect(match).toBeTruthy();
    const nextData = JSON.parse(match![1]);
    expect(nextData.isFallback).toBe(true);
  });

  it("includes isFallback: false in __NEXT_DATA__", async () => {
    const res = await fetch(`${baseUrl}/products/widget`);
    const html = await res.text();
    const match = html.match(
      /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
    );
    expect(match).toBeTruthy();
    const nextData = JSON.parse(match![1]);
    expect(nextData.isFallback).toBe(false);
  });

  // ── Cross-origin request protection ─────────────────────────────────
  it("blocks page requests with cross-origin Origin header", async () => {
    const res = await fetch(`${baseUrl}/`, {
      headers: {
        Origin: "https://evil.com",
        Host: new URL(baseUrl).host,
      },
    });
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(text).toBe("Forbidden");
  });

  it("blocks API requests with cross-origin Origin header", async () => {
    const res = await fetch(`${baseUrl}/api/hello`, {
      headers: {
        Origin: "https://external.io",
        Host: new URL(baseUrl).host,
      },
    });
    expect(res.status).toBe(403);
  });

  it("blocks requests with cross-site Sec-Fetch headers", async () => {
    // Node.js fetch overrides Sec-Fetch-* headers (they're forbidden headers
    // in the Fetch spec). Use raw HTTP to simulate browser behavior.
    const http = await import("node:http");
    const url = new URL(baseUrl);
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: "/",
          method: "GET",
          headers: {
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "no-cors",
          },
        },
        (res) => resolve(res.statusCode ?? 0),
      );
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it("allows page requests from localhost origin", async () => {
    const res = await fetch(`${baseUrl}/`, {
      headers: {
        Origin: baseUrl,
        Host: new URL(baseUrl).host,
      },
    });
    expect(res.status).toBe(200);
  });

  it("allows page requests without Origin header", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
  });

  // Next.js has no `.html` route aliases: `/about.html` is its own path.
  // Routing it as `/about` would bypass middleware gated on `/about`.
  it("routes .html request paths as written in development", async () => {
    const canonical = await fetch(`${baseUrl}/middleware-protected-data`);
    expect(canonical.status).toBe(403);

    const cases = [
      ["/middleware-protected-data.html", "only visible after middleware"],
      ["/middleware-protected-data.html?x=1", "only visible after middleware"],
      ["/index.html", "Hello, vinext!"],
      ["/api/hello.html", "Hello from API!"],
    ];
    for (const [pathname, body] of cases) {
      const response = await fetch(`${baseUrl}${pathname}`);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain(body);
    }

    // `.html` stays part of the path, so a dynamic route still receives it.
    const docs = await fetch(`${baseUrl}/docs/release/foo.html`);
    expect(docs.status).toBe(200);
    expect(await docs.text()).toMatch(/Path:\s*(<!--\s*-->)?\s*release\/foo\.html/);
  });

  // ── /_next/data JSON endpoint (issue #1330) ──────────────────────
  // Ported from Next.js: test/e2e/middleware-general/test/index.test.ts
  // ("should trigger middleware for data requests").
  describe("/_next/data JSON endpoint", () => {
    // pages-basic's next.config.mjs pins the build id to "test-build-id".
    // In dev the plugin now reads this from the resolved config so the
    // value matches the prod-server's embedded buildId.
    const BUILD_ID = "test-build-id";

    // Ported from Next.js: test/e2e/middleware-general/test/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-general/test/index.test.ts
    it("does not treat a normal URL as a data request from x-nextjs-data alone", async () => {
      const res = await fetch(`${baseUrl}/old-page`, {
        redirect: "manual",
        headers: { "x-nextjs-data": "1" },
      });
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toContain("/about");
      expect(res.headers.get("x-nextjs-redirect")).toBeNull();
    });

    it("adds x-nextjs-rewrite for a real data URL rewritten by middleware", async () => {
      const res = await fetch(`${baseUrl}/_next/data/${BUILD_ID}/rewritten.json`);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-nextjs-rewrite")).toBe("/ssr");
      expect(res.headers.get("x-middleware-rewrite")).toBeNull();
    });

    it("returns { pageProps } JSON for a getServerSideProps page", async () => {
      const res = await fetch(`${baseUrl}/_next/data/${BUILD_ID}/ssr.json`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      const json = (await res.json()) as { pageProps: { message: string } };
      expect(json.pageProps.message).toBe("Hello from getServerSideProps");
    });

    // Next.js gives getServerSideProps the real response and never resets
    // `res.statusCode` for a data request (pages-handler.ts
    // `sendRenderResult`), so the data response keeps the gSSP status and
    // each cookie, like the HTML response for the same page.
    it("keeps the getServerSideProps status and each cookie on the data response", async () => {
      const document = await fetch(`${baseUrl}/gssp-status-cookies`);
      expect(document.status).toBe(401);
      expect(document.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);

      const data = await fetch(`${baseUrl}/_next/data/${BUILD_ID}/gssp-status-cookies.json`);
      expect(data.status).toBe(401);
      expect(data.headers.get("content-type")).toContain("application/json");
      // Next.js decides the matched path before the page renders, so the
      // status getServerSideProps sets keeps it.
      expect(data.headers.get("x-nextjs-matched-path")).toBe("/gssp-status-cookies");
      expect(data.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
      // getServerSideProps sees it on `res`, as Next.js sets it in the route
      // module's `prepare`.
      await expect(data.json()).resolves.toMatchObject({
        pageProps: { gated: true, matchedPath: "/gssp-status-cookies" },
      });

      // A status that carries no body (204, 205, 304) can't be paired with the
      // JSON payload in a fetch Response. Node drops the body for it, so the
      // data response keeps the status and the cookies with an empty body.
      const noContent = await fetch(
        `${baseUrl}/_next/data/${BUILD_ID}/gssp-status-cookies.json?status=204`,
      );
      expect(noContent.status).toBe(204);
      expect(noContent.headers.get("content-type")).toContain("application/json");
      expect(noContent.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
      expect(await noContent.text()).toBe("");

      // Next.js ends a data redirect on the same res too, so the status
      // getServerSideProps set before returning `{ redirect }` is kept.
      const redirect = await fetch(
        `${baseUrl}/_next/data/${BUILD_ID}/gssp-status-cookies.json?redirect=1`,
      );
      expect(redirect.status).toBe(401);
      expect(redirect.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
      await expect(redirect.json()).resolves.toMatchObject({
        pageProps: { __N_REDIRECT: "/about", __N_REDIRECT_STATUS: 307 },
      });

      // Node sends a body with 205, and fetch hides it, so read it raw. The
      // dev data response drops it, as the production fetch response does,
      // with the framing headers getServerSideProps set: a Content-Length
      // left behind makes the client wait for bytes that never arrive. Node
      // frames the empty body itself, with a zero-length chunk.
      const getRaw = (query: string) =>
        new Promise<{ status: number; body: string; length?: string; encoding?: string }>(
          (resolve, reject) => {
            const req = httpGet(
              `${baseUrl}/_next/data/${BUILD_ID}/gssp-status-cookies.json?${query}`,
              (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.on("end", () =>
                  resolve({
                    status: res.statusCode ?? 0,
                    body: Buffer.concat(chunks).toString(),
                    length: res.headers["content-length"],
                    encoding: res.headers["content-encoding"],
                  }),
                );
                res.on("error", reject);
              },
            ).on("error", reject);
            req.setTimeout(5000, () => req.destroy(new Error(`timed out: ${query}`)));
          },
        );
      const bodyless = { status: 205, body: "", length: undefined, encoding: undefined };
      await expect(getRaw("status=205")).resolves.toEqual(bodyless);
      await expect(getRaw("status=205&framing=1")).resolves.toEqual(bodyless);
      await expect(getRaw("status=205&framing=1&redirect=1")).resolves.toEqual(bodyless);
    });

    it("returns { pageProps } JSON for a getStaticProps page", async () => {
      // /isr-test uses getStaticProps with revalidate; the data endpoint
      // must bypass the HTML ISR cache and surface the props as JSON
      // (mirroring Next.js' `isNextDataRequest` cache-bypass path).
      const res = await fetch(`${baseUrl}/_next/data/${BUILD_ID}/isr-test.json`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      const json = (await res.json()) as { pageProps: Record<string, unknown> };
      expect(json).toHaveProperty("pageProps");
      expect(typeof json.pageProps).toBe("object");
    });

    it("normalizes the URL to /<page> BEFORE middleware runs", async () => {
      const res = await fetch(`${baseUrl}/_next/data/${BUILD_ID}/ssr.json`);
      expect(res.status).toBe(200);
      // Middleware exposes the pathname it observed via `x-mw-pathname`.
      // The raw `/_next/data/...` should never reach the middleware function —
      // Next.js normalizes it to `/ssr` first.
      expect(res.headers.get("x-mw-pathname")).toBe("/ssr");
      // The middleware also sets `x-custom-middleware: active` on every match,
      // proving the middleware actually executed for this request.
      expect(res.headers.get("x-custom-middleware")).toBe("active");
    });

    it("does not reinterpret encoded URL controls as data paths in development", async () => {
      const canonical = await fetch(
        `${baseUrl}/_next/data/${BUILD_ID}/middleware-protected-data.json`,
      );
      expect(canonical.status).toBe(403);

      const paths = [
        `/%09_next/data/${BUILD_ID}/middleware-protected-data.json`,
        `/_ne%0Axt/data/${BUILD_ID}/middleware-protected-data.json`,
        `/_next/%0Ddata/${BUILD_ID}/middleware-protected-data.json`,
      ];
      for (const pathname of paths) {
        const response = await fetch(`${baseUrl}${pathname}`);
        expect(response.status).toBe(404);
        expect(await response.text()).not.toContain("only visible after middleware");
      }
    });

    it("preserves encoded URL controls in dynamic page parameters in development", async () => {
      const page = await fetch(`${baseUrl}/posts/foo%09`);
      expect(page.status).toBe(200);

      const data = await fetch(`${baseUrl}/_next/data/${BUILD_ID}/posts/foo%09.json`);
      expect(data.status).toBe(200);
      await expect(data.json()).resolves.toMatchObject({
        pageProps: { id: "foo\t" },
      });
    });

    it("returns the middleware data miss as a JSON 404 for an unknown page", async () => {
      const res = await fetch(`${baseUrl}/_next/data/${BUILD_ID}/totally-missing-page.json`);
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("x-nextjs-matched-path")).toBe("/totally-missing-page");
      // Body must still be valid JSON so naive clients calling `.json()` do
      // not throw before checking the status code.
      expect(await res.json()).toEqual({});
    });

    it("returns canonical notFound JSON when getStaticPaths fallback:false rejects the path", async () => {
      // /blog/[slug] has `fallback: false` and only allows the slugs listed
      // in getStaticPaths. Next.js itself renders its HTML error response for
      // this specific miss, but vinext intentionally keeps its existing JSON
      // response and uses Next's canonical notFound data representation so the
      // client router recognizes the SSG miss.
      // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/route-modules/pages/pages-handler.ts
      const res = await fetch(
        `${baseUrl}/_next/data/${BUILD_ID}/blog/this-slug-does-not-exist.json`,
      );
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({ notFound: true });
    });

    // Removing `.json` from `...json` leaves a `..` segment, and the page URL
    // built from `/external-headers/..` resolves to `/`. The
    // `/external-headers/:path*` rule must not decorate the home page's data.
    // Next.js 16.2.7 never serves another page's props for these URLs.
    it("returns JSON 404 for a data URL whose page path strips to a dot segment", async () => {
      for (const page of [
        "external-headers/...json",
        "external-headers/..json",
        "external-headers/%2E%2e.json",
        "external-headers/.%2e.json",
        "...json",
      ]) {
        const res = await fetch(`${baseUrl}/_next/data/${BUILD_ID}/${page}`);
        expect(res.status, page).toBe(404);
        expect(res.headers.get("x-config-header"), page).toBeNull();
        expect(await res.json(), page).toEqual({});
      }

      // `....json` strips to the ordinary segment `...`.
      const dotted = await fetch(`${baseUrl}/_next/data/${BUILD_ID}/posts/....json`);
      expect(dotted.status).toBe(200);
      await expect(dotted.json()).resolves.toMatchObject({ pageProps: { id: "..." } });

      // A double-encoded dot is an ordinary character in the param value.
      const encoded = await fetch(`${baseUrl}/_next/data/${BUILD_ID}/posts/%252e%252e.json`);
      expect(encoded.status).toBe(200);
      await expect(encoded.json()).resolves.toMatchObject({ pageProps: { id: "%2e%2e" } });
    });

    it("returns JSON 404 for a stale buildId (dev)", async () => {
      // Mirrors the prod-server path: when the buildId in the URL doesn't
      // match the resolved buildId we surface a JSON 404 right away so the
      // client can hard-navigate (instead of parsing Vite's HTML 404).
      const res = await fetch(`${baseUrl}/_next/data/wrong-build-id/ssr.json`);
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({});
    });

    // ── x-nextjs-deployment-id on dev _next/data exits (issue #1829) ──
    // The fixture server runs in-process, so the dev middleware (index.ts)
    // and SSR handler (dev-server.ts) read the real `process.env` at request
    // time. Set NEXT_DEPLOYMENT_ID per-test to exercise the deployment-skew
    // header on the dev-only exits that have no prod/worker equivalent test.
    describe("x-nextjs-deployment-id (dev)", () => {
      const DEPLOYMENT_ID = "dev-deploy-abc";

      /** Run `fn` with NEXT_DEPLOYMENT_ID set, restoring the env after. */
      async function withDeploymentId(fn: () => Promise<void>): Promise<void> {
        const saved = process.env.NEXT_DEPLOYMENT_ID;
        process.env.NEXT_DEPLOYMENT_ID = DEPLOYMENT_ID;
        try {
          await fn();
        } finally {
          if (saved === undefined) {
            delete process.env.NEXT_DEPLOYMENT_ID;
          } else {
            process.env.NEXT_DEPLOYMENT_ID = saved;
          }
        }
      }

      it("sets the header on the stale-buildId JSON 404", async () => {
        // Exercises the wrong-buildId data 404 in the plugin middleware
        // (index.ts `_next/data` normalization) — the primary skew trigger:
        // a stale client whose buildId no longer matches the server.
        await withDeploymentId(async () => {
          const res = await fetch(`${baseUrl}/_next/data/wrong-build-id/ssr.json`);
          expect(res.status).toBe(404);
          expect(res.headers.get("content-type")).toContain("application/json");
          expect(res.headers.get("x-nextjs-deployment-id")).toBe(DEPLOYMENT_ID);
          expect(await res.json()).toEqual({});
        });
      });

      it("sets deployment and matched-path headers on the route-miss response", async () => {
        // Exercises createSSRHandler's `!match` data exit (dev-server.ts):
        // the page was removed under a new deployment, so a stale client's
        // data fetch must still see the header to hard-navigate.
        await withDeploymentId(async () => {
          const res = await fetch(`${baseUrl}/_next/data/${BUILD_ID}/totally-missing-page.json`);
          expect(res.status).toBe(404);
          expect(res.headers.get("content-type")).toContain("application/json");
          expect(res.headers.get("x-nextjs-deployment-id")).toBe(DEPLOYMENT_ID);
          expect(res.headers.get("x-nextjs-matched-path")).toBe("/totally-missing-page");
          expect(await res.json()).toEqual({});
        });
      });

      it("sets the header on the success { pageProps } response", async () => {
        // Exercises createSSRHandler's data success short-circuit
        // (dev-server.ts), matching the prod createPagesPageHandler tests.
        await withDeploymentId(async () => {
          const res = await fetch(`${baseUrl}/_next/data/${BUILD_ID}/ssr.json`);
          expect(res.status).toBe(200);
          expect(res.headers.get("x-nextjs-deployment-id")).toBe(DEPLOYMENT_ID);
          const json = (await res.json()) as { pageProps: { message: string } };
          expect(json.pageProps.message).toBe("Hello from getServerSideProps");
        });
      });

      it("omits the header on the /500 data response", async () => {
        // Next.js pages-handler.ts renders /500 as HTML for a data request
        // and guards the header with `!isErrorPage && !is500Page`.
        await withDeploymentId(async () => {
          const res = await fetch(`${baseUrl}/_next/data/${BUILD_ID}/500.json`);
          expect(res.status).toBe(500);
          expect(res.headers.get("x-nextjs-deployment-id")).toBeNull();
        });
      });

      it("omits the header when no deployment id is configured", async () => {
        // Without NEXT_DEPLOYMENT_ID / a configured deploymentId the header
        // must be absent on every exit — mirroring Next.js, which only sets
        // NEXT_NAV_DEPLOYMENT_ID_HEADER when `deploymentId` is configured.
        const staleRes = await fetch(`${baseUrl}/_next/data/wrong-build-id/ssr.json`);
        expect(staleRes.status).toBe(404);
        expect(staleRes.headers.get("x-nextjs-deployment-id")).toBeNull();

        const missRes = await fetch(`${baseUrl}/_next/data/${BUILD_ID}/totally-missing-page.json`);
        expect(missRes.status).toBe(404);
        expect(missRes.headers.get("x-nextjs-deployment-id")).toBeNull();
        expect(missRes.headers.get("x-nextjs-matched-path")).toBe("/totally-missing-page");

        const okRes = await fetch(`${baseUrl}/_next/data/${BUILD_ID}/ssr.json`);
        expect(okRes.status).toBe(200);
        expect(okRes.headers.get("x-nextjs-deployment-id")).toBeNull();
      });
    });
  });
});

describe("Pages Router dev preview response boundaries", () => {
  let fixtureRoot: string;
  let previewServer: ViteDevServer;
  let previewBaseUrl: string;

  beforeAll(async () => {
    fixtureRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-preview-dev-"));
    await fsp.symlink(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(fixtureRoot, "node_modules"),
      "junction",
    );
    await fsp.mkdir(path.join(fixtureRoot, "pages", "api"), { recursive: true });
    await fsp.mkdir(path.join(fixtureRoot, "pages", "no-fallback"), { recursive: true });
    await fsp.mkdir(path.join(fixtureRoot, "pages", "fallback"), { recursive: true });
    await fsp.writeFile(path.join(fixtureRoot, "package.json"), JSON.stringify({ type: "module" }));
    await fsp.writeFile(
      path.join(fixtureRoot, "next.config.mjs"),
      `export default { generateBuildId: async () => "preview-build-id" };\n`,
    );
    await fsp.writeFile(
      path.join(fixtureRoot, "pages", "_app.tsx"),
      `export default function App({ Component, pageProps }) {
  return <Component {...pageProps} />;
}
App.getInitialProps = async ({ Component, ctx }) => ({
  pageProps: Component.getInitialProps ? await Component.getInitialProps(ctx) : {},
});
`,
    );
    await fsp.writeFile(
      path.join(fixtureRoot, "pages", "api", "preview.ts"),
      `export default function handler(_req, res) {
  res.setPreviewData({ draft: true });
  res.end();
}\n`,
    );
    await fsp.writeFile(
      path.join(fixtureRoot, "pages", "preview.tsx"),
      `export function getServerSideProps({ preview, previewData, res }) {
  res.setHeader("Cache-Control", "public, max-age=600");
  return { props: { preview: preview ?? false, previewData: previewData ?? null } };
}
export default function PreviewPage({ preview }) {
  return <p id="preview">{String(preview)}</p>;
}\n`,
    );
    await fsp.writeFile(
      path.join(fixtureRoot, "pages", "gssp-not-found.tsx"),
      `export function getServerSideProps() { return { notFound: true }; }
export default function Page() { return null; }\n`,
    );
    await fsp.writeFile(
      path.join(fixtureRoot, "pages", "gsp-not-found.tsx"),
      `export function getStaticProps() { return { notFound: true }; }
export default function Page() { return null; }\n`,
    );
    await fsp.writeFile(
      path.join(fixtureRoot, "pages", "initial-props.tsx"),
      `export default function InitialPropsPage() {
  return <p id="initial-props">page</p>;
}
InitialPropsPage.getInitialProps = async () => ({ ok: true });
`,
    );
    const fallbackPage = `export function getStaticPaths() {
  return { paths: [{ params: { post: "first" } }], fallback: FALLBACK_VALUE };
}
export function getStaticProps({ params, preview, previewData }) {
  return { props: { params, preview: preview ?? false, previewData: previewData ?? null } };
}
export default function Page(props) {
  return <pre id="props">{JSON.stringify(props)}</pre>;
}
`;
    await fsp.writeFile(
      path.join(fixtureRoot, "pages", "no-fallback", "[post].tsx"),
      fallbackPage.replace("FALLBACK_VALUE", "false"),
    );
    await fsp.writeFile(
      path.join(fixtureRoot, "pages", "fallback", "[post].tsx"),
      fallbackPage.replace("FALLBACK_VALUE", "true"),
    );
    ({ server: previewServer, baseUrl: previewBaseUrl } = await startFixtureServer(fixtureRoot));
  });

  afterAll(async () => {
    await previewServer?.close();
    await fsp.rm(fixtureRoot, { recursive: true, force: true });
  });

  async function enablePreview(): Promise<string> {
    const response = await fetch(`${previewBaseUrl}/api/preview`);
    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(2);
    return cookies.map((cookie) => cookie.split(";", 1)[0]).join("; ");
  }

  function tamperPreviewCookie(cookie: string): string {
    return cookie.replace(
      /(__next_preview_data=)([^;])([^;]*)/,
      (_match, prefix: string, first: string, rest: string) =>
        `${prefix}${first === "a" ? "b" : "a"}${rest}`,
    );
  }

  it("applies preview no-store after user headers for HTML and data", async () => {
    const cookie = await enablePreview();
    for (const pathname of ["/preview", "/_next/data/preview-build-id/preview.json"]) {
      const response = await fetch(`${previewBaseUrl}${pathname}`, { headers: { cookie } });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
    }
  });

  it("renders unlisted fallback false and fallback true paths with real preview props", async () => {
    const cookie = await enablePreview();

    const noFallbackWithoutPreview = await fetch(`${previewBaseUrl}/no-fallback/second`);
    expect(noFallbackWithoutPreview.status).toBe(404);

    for (const pathname of ["/no-fallback/second", "/fallback/second"]) {
      const response = await fetch(`${previewBaseUrl}${pathname}`, { headers: { cookie } });
      expect(response.status).toBe(200);
      const html = await response.text();
      const nextDataMatch = html.match(
        /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
      );
      expect(nextDataMatch).toBeTruthy();
      const nextData = JSON.parse(nextDataMatch![1]!);
      expect(nextData.props.pageProps).toEqual({
        params: { post: "second" },
        preview: true,
        previewData: { draft: true },
      });
      expect(nextData.isFallback).toBe(false);
    }
  });

  it("preserves __N_PREVIEW after custom App getInitialProps", async () => {
    const cookie = await enablePreview();
    const response = await fetch(`${previewBaseUrl}/preview`, { headers: { cookie } });
    expect(response.status).toBe(200);
    const html = await response.text();
    const nextDataMatch = html.match(
      /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
    );
    expect(nextDataMatch).toBeTruthy();
    expect(JSON.parse(nextDataMatch![1]!).props.__N_PREVIEW).toBe(true);
  });

  it("does not activate preview for getInitialProps-only pages", async () => {
    const cookie = await enablePreview();
    const response = await fetch(`${previewBaseUrl}/initial-props`, { headers: { cookie } });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).not.toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    const html = await response.text();
    const nextDataMatch = html.match(
      /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
    );
    expect(nextDataMatch).toBeTruthy();
    const nextData = JSON.parse(nextDataMatch![1]!);
    expect(nextData.isPreview).toBeUndefined();
    expect(nextData.props.__N_PREVIEW).toBeUndefined();
  });

  it("expires tampered preview cookies for HTML and data", async () => {
    const cookie = tamperPreviewCookie(await enablePreview());
    for (const pathname of ["/preview", "/_next/data/preview-build-id/preview.json"]) {
      const response = await fetch(`${previewBaseUrl}${pathname}`, { headers: { cookie } });
      expect(response.status).toBe(200);
      expect(response.headers.getSetCookie()).toEqual([
        expect.stringMatching(/^__prerender_bypass=; Expires=/),
        expect.stringMatching(/^__next_preview_data=; Expires=/),
      ]);
    }
  });

  it("expires tampered preview cookies on notFound HTML and data exits", async () => {
    const cookie = tamperPreviewCookie(await enablePreview());
    for (const page of ["gssp-not-found", "gsp-not-found"]) {
      for (const pathname of [`/${page}`, `/_next/data/preview-build-id/${page}.json`]) {
        const response = await fetch(`${previewBaseUrl}${pathname}`, { headers: { cookie } });
        expect(response.status).toBe(404);
        expect(response.headers.getSetCookie()).toEqual([
          expect.stringMatching(/^__prerender_bypass=; Expires=/),
          expect.stringMatching(/^__next_preview_data=; Expires=/),
        ]);
        if (!pathname.startsWith("/_next/data/")) {
          // The cleanup isn't draft mode (tryGetPreviewData() returns false),
          // so the rendered 404 keeps the development `no-store`.
          expect(response.headers.get("cache-control")).toBe("no-store");
        } else if (page === "gssp-not-found") {
          // The notFound data response keeps getServerSideProps's own
          // `revalidate: 0` policy, as it does without the cookie.
          expect(response.headers.get("cache-control")).toBe(
            "private, no-cache, no-store, max-age=0, must-revalidate",
          );
        }
      }
    }
  });

  it("keeps the preview policy on rendered notFound documents", async () => {
    const cookie = await enablePreview();
    for (const page of ["gssp-not-found", "gsp-not-found"]) {
      const response = await fetch(`${previewBaseUrl}/${page}`, { headers: { cookie } });
      await response.text();
      expect(response.status).toBe(404);
      // Draft mode applies after the development `no-store`, as in Next.js.
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
    }
  });
});

describe("Pages Router dev dot-path rewrite preflight", () => {
  let server: ViteDevServer;
  let baseUrl: string;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-dot-path-rewrite-"));
    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.mkdir(path.join(tmpDir, "public"), { recursive: true });
    await fsp.symlink(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(tmpDir, "node_modules"),
      "junction",
    );
    await fsp.writeFile(
      path.join(tmpDir, "pages", "about.tsx"),
      `export default function About() { return <div>rewritten download page</div>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "public", "unrelated.txt"), "unrelated asset");
    await fsp.writeFile(
      path.join(tmpDir, "next.config.mjs"),
      `export default {
  async rewrites() {
    return {
      beforeFiles: [{
        source: "/download.txt",
        has: [{ type: "header", key: "x-download-rewrite", value: "enabled" }],
        destination: "/about",
      }],
      afterFiles: [],
      fallback: [],
    };
  },
};
`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "middleware.ts"),
      `import { NextResponse } from "next/server";

export default function middleware(request) {
  if (new URL(request.url).searchParams.has("rewrite")) {
    const headers = new Headers(request.headers);
    headers.set("x-download-rewrite", "enabled");
    return NextResponse.next({ request: { headers } });
  }
  return NextResponse.next();
}

export const config = { matcher: "/download.txt" };
`,
    );

    ({ server, baseUrl } = await startFixtureServer(tmpDir));
  }, 30000);

  afterAll(async () => {
    await server?.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("runs middleware before evaluating has conditions for dot-path rewrites", async () => {
    const response = await fetch(`${baseUrl}/download.txt?rewrite`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toContain("rewritten download page");
  });

  it("does not apply the rewrite when the post-middleware condition is false", async () => {
    const response = await fetch(`${baseUrl}/download.txt`);

    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("rewritten download page");
  });

  it("does not route unrelated dot-path assets through rewrite handling", async () => {
    const response = await fetch(`${baseUrl}/unrelated.txt`);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("unrelated asset");
  });
});

describe("Pages Router dev dot-path i18n preflight", () => {
  let server: ViteDevServer;
  let baseUrl: string;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-dot-path-i18n-"));
    await fsp.mkdir(path.join(tmpDir, "pages", "docs"), { recursive: true });
    await fsp.mkdir(path.join(tmpDir, "pages", "api", "users"), { recursive: true });
    await fsp.symlink(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(tmpDir, "node_modules"),
      "junction",
    );
    await fsp.writeFile(
      path.join(tmpDir, "pages", "docs", "[...slug].tsx"),
      `export default function Docs({ slug }) {
  return <div>i18n docs {slug}</div>;
}

export function getServerSideProps({ params }) {
  return { props: { slug: params.slug.join("/") } };
}
`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "pages", "api", "users", "[id].ts"),
      `export default function handler(req, res) {
  res.status(200).json({ id: req.query.id });
}
`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "next.config.mjs"),
      `export default {
  i18n: {
    locales: ["en", "fr"],
    defaultLocale: "en",
  },
};
`,
    );

    ({ server, baseUrl } = await startFixtureServer(tmpDir));
  }, 30000);

  afterAll(async () => {
    await server?.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  // Next.js parity: filesystem route matching normalizes locale prefixes before
  // matching dynamic pages. Source: packages/next/src/server/lib/router-utils/filesystem.ts
  it("keeps locale-prefixed dotted dynamic page segments in the Pages pipeline", async () => {
    const res = await fetch(`${baseUrl}/fr/docs/release/v1.2`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toContain("i18n docs");
    expect(html).toMatch(/release\/v1\.2/);
  });

  // The shared Pages pipeline strips locale prefixes before API route lookup for
  // Next.js middleware redirect parity; this dev preflight must mirror that lookup.
  it("keeps locale-prefixed dotted dynamic API route segments in the Pages pipeline", async () => {
    const res = await fetch(`${baseUrl}/fr/api/users/alpha.beta`);
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data).toEqual({ id: "alpha.beta" });
  });
});

describe("Pages Router dev server origin check", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR));
  }, 30000);

  afterAll(async () => {
    await server?.close();
  });

  it("allows requests with no Origin header (direct navigation)", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
  });

  it("allows same-origin requests", async () => {
    const res = await fetch(`${baseUrl}/`, {
      headers: { Origin: baseUrl },
    });
    expect(res.status).toBe(200);
  });

  it("blocks cross-origin requests", async () => {
    const res = await fetch(`${baseUrl}/`, {
      headers: { Origin: "http://evil.com" },
    });
    expect(res.status).toBe(403);
  });

  it("blocks cross-origin requests to /@* Vite internal paths", async () => {
    const res = await fetch(`${baseUrl}/@fs/etc/passwd`, {
      headers: { Origin: "http://evil.com" },
    });
    expect(res.status).toBe(403);
  });

  it("blocks cross-origin requests to /__vite internal paths", async () => {
    const res = await fetch(`${baseUrl}/__vite_ping`, {
      headers: { Origin: "http://evil.com" },
    });
    expect(res.status).toBe(403);
  });

  it("blocks cross-origin requests to /node_modules paths", async () => {
    const res = await fetch(`${baseUrl}/node_modules/.vite/deps/react.js`, {
      headers: { Origin: "http://evil.com" },
    });
    expect(res.status).toBe(403);
  });

  it("blocks requests with malformed Origin header", async () => {
    const res = await fetch(`${baseUrl}/`, {
      headers: { Origin: "not-a-url" },
    });
    expect(res.status).toBe(403);
  });

  it("blocks image endpoint redirect to /@* internal paths", async () => {
    const res = await fetch(`${baseUrl}/_next/image?url=/@fs/etc/passwd&w=100&q=75`, {
      redirect: "manual",
    });
    expect(res.status).toBe(400);
  });

  it("blocks image endpoint redirect to /__vite internal paths", async () => {
    const res = await fetch(`${baseUrl}/_next/image?url=/__vite_hmr&w=100&q=75`, {
      redirect: "manual",
    });
    expect(res.status).toBe(400);
  });

  it("blocks image endpoint redirect to /node_modules paths", async () => {
    const res = await fetch(
      `${baseUrl}/_next/image?url=/node_modules/.vite/manifest.json&w=100&q=75`,
      {
        redirect: "manual",
      },
    );
    expect(res.status).toBe(400);
  });

  it("never redirects the image endpoint off-site for a source that resolves to //", async () => {
    for (const source of [
      "/a/..//evil.com",
      "/..//evil.com",
      "/a/%2e%2e//evil.com",
      "/a/..\\/evil.com",
    ]) {
      const res = await fetch(
        `${baseUrl}/_next/image?url=${encodeURIComponent(source)}&w=640&q=75`,
        { redirect: "manual" },
      );
      expect(res.status, source).toBe(400);
      expect(res.headers.get("location"), source).toBeNull();
    }
  });

  // Next.js runs the image endpoint in dev too, fetching a local source
  // in-process (fetchInternalImage): test/e2e/image-optimizer/util.ts, which
  // also runs under `next dev`, expects the image with its headers there, and
  // setResponseHeaders sends `max-age=0` in dev.
  it("serves a local /_next/image source with the image headers instead of redirecting", async () => {
    const res = await fetch(`${baseUrl}/_next/image?url=%2Fheart.png&w=64&q=75`, {
      redirect: "manual",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(res.headers.get("content-security-policy")).toBe(
      "script-src 'none'; frame-src 'none'; sandbox;",
    );
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-disposition")).toBe("inline");
    const etag = res.headers.get("etag");
    expect(etag).toMatch(/^[\w-]+$/);
    const file = await fsp.readFile(path.join(FIXTURE_DIR, "public/heart.png"));
    expect(Buffer.from(await res.arrayBuffer()).equals(file)).toBe(true);

    // fetch() adds `Cache-Control: no-cache` to a conditional request, which
    // forces a full response, so revalidate over raw HTTP like a browser does.
    const notModified = await new Promise<{ status?: number; etag?: string | string[] }>(
      (resolve, reject) => {
        httpGet(
          `${baseUrl}/_next/image?url=%2Fheart.png&w=64&q=75`,
          { headers: { "If-None-Match": etag! } },
          (response) => {
            response.resume();
            response.on("end", () =>
              resolve({ status: response.statusCode, etag: response.headers.etag }),
            );
          },
        ).on("error", reject);
      },
    );
    expect(notModified).toEqual({ status: 304, etag });
  });

  // The App Router's image endpoint (withImageSignalHeaders) keeps the staged
  // representation headers off the image.
  it("keeps staged representation headers off a dev /_next/image response", async () => {
    const res = await fetch(`${baseUrl}/_next/image?url=%2Fheart.png&w=64&q=75`, {
      headers: { "x-representation-headers": "1" },
      redirect: "manual",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-config-image")).toBe("1");
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-encoding")).toBeNull();
    // As Next.js' sendResponse, which never replaces a configured Content-Range.
    expect(res.headers.get("content-range")).toBe("bytes 0-1/2");
    const file = await fsp.readFile(path.join(FIXTURE_DIR, "public/heart.png"));
    expect(Buffer.from(await res.arrayBuffer()).equals(file)).toBe(true);
  });

  // As withImageSignalHeaders does on the App Router, only an image replaces a
  // staged Content-Type and Content-Encoding, so an error keeps them.
  it("keeps a staged Content-Type and Content-Encoding on a dev /_next/image error", async () => {
    const { status, headers } = await new Promise<{
      status?: number;
      headers: IncomingHttpHeaders;
    }>((resolve, reject) => {
      httpGet(
        `${baseUrl}/_next/image?url=%2Flogo.svg&w=64&q=75`,
        { headers: { "x-representation-headers": "1" } },
        (response) => {
          response.resume();
          response.on("end", () =>
            resolve({ status: response.statusCode, headers: response.headers }),
          );
        },
      ).on("error", reject);
    });
    expect(status).toBe(400);
    expect(headers["x-config-image"]).toBe("1");
    expect(headers["content-type"]).toBe("text/x-config");
    expect(headers["content-encoding"]).toBe("gzip");
    expect(headers["content-range"]).toBe("bytes 0-1/2");
  });

  it("refuses an SVG dev /_next/image source without dangerouslyAllowSVG", async () => {
    const res = await fetch(`${baseUrl}/_next/image?url=%2Flogo.svg&w=64&q=75`, {
      redirect: "manual",
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).toBe('"url" parameter is valid but image type is not allowed');
  });

  it("runs a dev /_next/image source with the image request's method", async () => {
    const imageUrl = `${baseUrl}/_next/image?url=%2Fapi%2Fimage-route-source%2Fmethod&w=64&q=75`;
    const post = await fetch(imageUrl, { method: "POST", body: "ignored", redirect: "manual" });
    expect(post.status).toBe(200);
    expect(post.headers.get("content-type")).toBe("image/png");
    await post.arrayBuffer();

    for (const method of ["GET", "HEAD"]) {
      const res = await fetch(imageUrl, { method, redirect: "manual" });
      expect(res.status, method).toBe(400);
      await res.arrayBuffer();
    }
  });

  // Ported from Next.js: fetchInternalImage follows a local source's redirect
  // and rejects its other statuses outside 200-299
  // (packages/next/src/server/image-optimizer.ts), in dev too.
  it("follows a dev /_next/image source's redirect and keeps a route's 404", async () => {
    const redirected = await fetch(
      `${baseUrl}/_next/image?url=${encodeURIComponent("/image-source-redirect.png")}&w=64&q=75`,
      { redirect: "manual" },
    );
    expect(redirected.status).toBe(200);
    expect(redirected.headers.get("content-type")).toBe("image/png");
    await redirected.arrayBuffer();

    const missing = await fetch(
      `${baseUrl}/_next/image?url=${encodeURIComponent("/posts/missing")}&w=64&q=75`,
      { redirect: "manual" },
    );
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe('"url" parameter is valid but internal response is invalid');
  });
});

// Ported from Next.js: test/development/basic/allowed-dev-origins.test.ts
// https://github.com/vercel/next.js/blob/canary/test/development/basic/allowed-dev-origins.test.ts
describe("Pages Router allowedDevOrigins config", () => {
  let server: ViteDevServer;
  let baseUrl: string;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-allowed-dev-origins-"));
    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.symlink(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(tmpDir, "node_modules"),
      "junction",
    );
    await fsp.writeFile(
      path.join(tmpDir, "pages", "index.tsx"),
      `export default function Home() { return <div>allowed-dev-origins-pages</div>; }`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "next.config.mjs"),
      `export default {
  allowedDevOrigins: ["allowed.example.com"],
  experimental: {
    serverActions: {
      allowedOrigins: ["actions.example.com"],
    },
  },
};
`,
    );
    ({ server, baseUrl } = await startFixtureServer(tmpDir));
  }, 30000);

  afterAll(async () => {
    try {
      (
        server?.httpServer as
          | {
              closeAllConnections?: () => void;
            }
          | undefined
      )?.closeAllConnections?.();
      await Promise.race([server?.close(), new Promise((resolve) => setTimeout(resolve, 5000))]);
    } catch {
      // Best-effort cleanup: the temp directory removal below is the durable assertion.
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }, 30000);

  it("allows cross-origin requests from allowedDevOrigins", async () => {
    const res = await fetch(`${baseUrl}/`, {
      headers: { Origin: "http://allowed.example.com" },
    });
    await res.text();
    expect(res.status).toBe(200);
  });

  it("does not treat serverActions.allowedOrigins as allowedDevOrigins", async () => {
    const res = await fetch(`${baseUrl}/`, {
      headers: { Origin: "http://actions.example.com" },
    });
    await res.text();
    expect(res.status).toBe(403);
  });
});

// Ported from Next.js: test/e2e/i18n-api-support/index.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/i18n-api-support/index.test.ts
// Next.js resolves fallback rewrites after an API filesystem miss instead of
// immediately returning "404 - API route not found".
describe("Pages Router unmatched API fallback rewrites", () => {
  it("proxies unmatched API requests with their method, query, headers, and body", async () => {
    const { createServer: createHttpServer } = await import("node:http");
    const upstream = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            body: Buffer.concat(chunks).toString("utf8"),
            header: req.headers["x-proxy-regression"],
            method: req.method,
            url: req.url,
          }),
        );
      });
    });
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-api-fallback-"));
    const outDir = path.join(tmpDir, "dist");
    let devServer: ViteDevServer | undefined;
    let prodServer: import("node:http").Server | undefined;

    try {
      await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
      const upstreamAddress = upstream.address();
      if (typeof upstreamAddress === "string" || upstreamAddress === null) {
        throw new Error("Expected upstream port");
      }

      await fsp.symlink(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(tmpDir, "node_modules"),
        "junction",
      );
      await fsp.mkdir(path.join(tmpDir, "pages", "api"), { recursive: true });
      await fsp.writeFile(path.join(tmpDir, "package.json"), JSON.stringify({ type: "module" }));
      await fsp.writeFile(path.join(tmpDir, "pages", "_app.tsx"), PAGES_APP_COMPONENT);
      await fsp.writeFile(
        path.join(tmpDir, "pages", "index.tsx"),
        `export default function Home() { return <main>API fallback fixture</main>; }\n`,
      );
      await fsp.writeFile(
        path.join(tmpDir, "pages", "api", "local.ts"),
        `export default function handler(_req, res) { res.status(200).json({ local: true }); }\n`,
      );
      await fsp.writeFile(
        path.join(tmpDir, "next.config.mjs"),
        `export default {
  basePath: "/docs",
  async rewrites() {
    return {
      beforeFiles: [],
      afterFiles: [],
      fallback: [{
        source: "/api/:path*",
        has: [{ type: "header", key: "x-use-api-fallback", value: "yes" }],
        missing: [{ type: "header", key: "x-block-api-fallback" }],
        destination: "http://127.0.0.1:${upstreamAddress.port}/auth/:path*?from=config",
      }],
    };
  },
};
`,
      );

      const assertRequests = async (baseUrl: string) => {
        const missingHasResponse = await fetch(`${baseUrl}/docs/api/session/gated`);
        expect(missingHasResponse.status).toBe(404);

        const blockedByMissingResponse = await fetch(`${baseUrl}/docs/api/session/gated`, {
          headers: {
            "x-block-api-fallback": "1",
            "x-use-api-fallback": "yes",
          },
        });
        expect(blockedByMissingResponse.status).toBe(404);

        const localResponse = await fetch(`${baseUrl}/docs/api/local`, {
          headers: { "x-use-api-fallback": "yes" },
        });
        expect(localResponse.status).toBe(200);
        await expect(localResponse.json()).resolves.toEqual({ local: true });

        const body = JSON.stringify({ grant: "fixture" });
        const response = await fetch(`${baseUrl}/docs/api/session/login?client=vinext`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-proxy-regression": "preserved",
            "x-use-api-fallback": "yes",
          },
          body,
        });
        expect(response.status).toBe(200);
        const upstreamRequest = (await response.json()) as {
          body: string;
          header?: string;
          method?: string;
          url?: string;
        };
        expect(upstreamRequest.body).toBe(body);
        expect(upstreamRequest.header).toBe("preserved");
        expect(upstreamRequest.method).toBe("POST");
        const upstreamUrl = new URL(upstreamRequest.url ?? "", "http://upstream.test");
        expect(upstreamUrl.pathname).toBe("/auth/session/login");
        expect(Object.fromEntries(upstreamUrl.searchParams)).toEqual({
          client: "vinext",
          from: "config",
        });
      };

      const dev = await startFixtureServer(tmpDir);
      devServer = dev.server;
      await assertRequests(dev.baseUrl);
      await devServer.close();
      devServer = undefined;

      await buildPagesFixtureToOutDir(tmpDir, outDir);
      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      prodServer = unwrapStartedProdServer(
        await startProdServer({ port: 0, host: "127.0.0.1", outDir }),
      );
      const prodAddress = prodServer.address();
      if (typeof prodAddress === "string" || prodAddress === null) {
        throw new Error("Expected production server port");
      }
      await assertRequests(`http://127.0.0.1:${prodAddress.port}`);
    } finally {
      await devServer?.close();
      await new Promise<void>((resolve) =>
        prodServer ? prodServer.close(() => resolve()) : resolve(),
      );
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  }, 120000);
});

describe("Virtual server entry generation", () => {
  it("generates valid JavaScript for the server entry", async () => {
    // Create a minimal server just to access the plugin's virtual module
    const testServer = await createServer({
      root: FIXTURE_DIR,
      cacheDir: testCacheDir(FIXTURE_DIR),
      configFile: false,
      plugins: [vinext()],
      server: { port: 0 },
      logLevel: "silent",
    });

    try {
      // Load the virtual module through Vite's SSR pipeline
      const entry = await testServer.ssrLoadModule("virtual:vinext-server-entry");

      // Verify it exports the expected functions
      expect(typeof entry.renderPage).toBe("function");
      expect(typeof entry.handleApiRoute).toBe("function");
    } finally {
      await testServer.close();
    }
  });

  it("client entry uses Next.js bracket format for dynamic route keys", async () => {
    // The client entry generates a pageLoaders map keyed by route pattern.
    // These keys MUST match __NEXT_DATA__.page (which uses Next.js bracket
    // format like "/posts/[id]"), not the internal Express-style ":id" format.
    // A mismatch prevents client-side hydration for dynamic route pages.
    const testServer = await createServer({
      root: FIXTURE_DIR,
      cacheDir: testCacheDir(FIXTURE_DIR),
      configFile: false,
      plugins: [vinext()],
      server: { port: 0 },
      logLevel: "silent",
    });

    try {
      const resolved = await testServer.pluginContainer.resolveId("virtual:vinext-client-entry");
      expect(resolved).toBeTruthy();
      const loaded = await testServer.pluginContainer.load(resolved!.id);
      expect(loaded).toBeTruthy();
      const code = typeof loaded === "string" ? loaded : ((loaded as any)?.code ?? "");

      // Dynamic routes should use [param] format, not :param
      // The fixture has pages/posts/[id].tsx
      expect(code).toContain('"/posts/[id]"');
      // Catch-all routes: pages/docs/[...slug].tsx
      expect(code).toContain('"/docs/[...slug]"');
      // Should NOT contain Express-style :param patterns for any route
      expect(code).not.toMatch(/["']\/(posts|blog|articles|docs|products)\/:[\w]+["']/);
      // Strip the `__VINEXT_PAGES_LINK_PREFETCH_ROUTES__` manifest before the
      // next two assertions. The manifest is exempt because it carries the
      // internal pattern shape (with `:slug+` / `:slug*`) so the client-side
      // hybrid owner resolver can rebuild a pattern from `patternParts` to
      // feed `routePrecedence`. The pageLoaders map (above) still uses
      // Next.js bracket format for hydration keys.
      const codeWithoutPrefetchManifest = code.replace(
        /__VINEXT_PAGES_LINK_PREFETCH_ROUTES__\s*=\s*(\[[\s\S]*?\]);/,
        "__VINEXT_PAGES_LINK_PREFETCH_ROUTES__ = /* stripped for test */;",
      );
      expect(codeWithoutPrefetchManifest).not.toContain(":slug+");
      expect(codeWithoutPrefetchManifest).not.toContain(":slug*");
    } finally {
      await testServer.close();
    }
  });

  it("dev Pages client assets expose _app global CSS and extensionless aliases", async () => {
    // Next.js includes /_app files in every Pages document before collecting
    // stylesheets:
    // .nextjs-ref/packages/next/src/pages/_document.tsx getDocumentFiles().
    const tmpDir = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-app-css-")),
    );
    const fixture = writePagesAppGlobalCssFixture(tmpDir);
    fs.unlinkSync(path.join(tmpDir, "node_modules"));
    symlinkDir(
      path.resolve(import.meta.dirname, "fixtures/cf-app-basic/node_modules"),
      path.join(tmpDir, "node_modules"),
    );
    fs.writeFileSync(
      path.join(tmpDir, "wrangler.jsonc"),
      JSON.stringify({
        name: "vinext-pages-css-alias-test",
        compatibility_date: "2026-04-01",
        compatibility_flags: ["nodejs_compat"],
        main: "vinext/server/fetch-handler",
        assets: { not_found_handling: "none", binding: "ASSETS" },
      }),
    );
    const cloudflareModule = (await import(
      pathToFileURL(path.join(tmpDir, "node_modules/@cloudflare/vite-plugin/dist/index.mjs")).href
    )) as { cloudflare(options?: { inspectorPort?: number | false }): import("vite").Plugin };
    const aliasedCssPath = path.join(tmpDir, "styles", "aliased.css");
    fs.writeFileSync(aliasedCssPath, ".aliased-css-pages-text { color: rgb(1, 2, 3); }\n");
    fs.writeFileSync(
      fixture.appPath,
      'import "@theme/global";\n' +
        'import "@theme/global-copy";\n' +
        fs.readFileSync(fixture.appPath, "utf8"),
    );
    const testServer = await createServer({
      root: tmpDir,
      cacheDir: testCacheDir(tmpDir),
      configFile: false,
      plugins: [
        vinext({ appDir: tmpDir }),
        cloudflareModule.cloudflare({ inspectorPort: false }),
        sourceVinextWorkerDeps(),
      ],
      resolve: {
        alias: {
          "@theme/global": aliasedCssPath,
          "@theme/global-copy": aliasedCssPath,
        },
      },
      server: { port: 0, cors: false },
      logLevel: "silent",
    });

    try {
      await testServer.listen();
      const addr = testServer.httpServer?.address();
      if (!addr || typeof addr !== "object") throw new Error("Expected dev server address");

      const res = await fetch(`http://localhost:${addr.port}/`);
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(html).toContain("Global CSS Pages Test");
      const stylesheetHrefs = getStylesheetHrefs(html);
      expect(stylesheetHrefs).toHaveLength(fixture.devStylesheetHrefs.length + 1);
      expect(stylesheetHrefs.filter((href) => href === "/styles/aliased.css")).toHaveLength(1);
      expect(stylesheetHrefs).not.toContain("/styles/query.css?raw");
      for (const href of fixture.devStylesheetHrefs) {
        expect(stylesheetHrefs).toContain(decodeURI(href));
      }
      expect(html).not.toContain("type-only.module.css");

      const aliasedStylesheetRes = await fetch(`http://localhost:${addr.port}/styles/aliased.css`, {
        headers: { accept: "text/css,*/*;q=0.1" },
      });
      expect(aliasedStylesheetRes.status).toBe(200);
      expect(aliasedStylesheetRes.headers.get("content-type")).toContain("text/css");
      expect((await aliasedStylesheetRes.text()).replace(/\s+/g, "")).toContain("color:rgb(1,2,3)");

      const headStyleIndex = html.indexOf(".global-css-pages-text { border-top-width: 0px; }");
      const firstAppStylesheetIndex = html.indexOf(decodeURI(fixture.devStylesheetHrefs[0]));
      expect(headStyleIndex).toBeGreaterThan(-1);
      expect(firstAppStylesheetIndex).toBeGreaterThan(headStyleIndex);

      for (const [index, href] of fixture.devStylesheetHrefs.entries()) {
        const stylesheetRes = await fetch(`http://localhost:${addr.port}${href}`, {
          headers: { accept: "text/css,*/*;q=0.1" },
        });
        expect(stylesheetRes.status).toBe(200);
        expect(stylesheetRes.headers.get("content-type")).toContain("text/css");
        const stylesheetText = (await stylesheetRes.text()).replace(/\s+/g, "");
        expect(stylesheetText).toContain(fixture.cssMarkers[index]!.replace(/\s+/g, ""));
      }

      const assetsModule = await testServer.ssrLoadModule("virtual:vinext-pages-client-assets");
      const assets = assetsModule.default as {
        clientEntry?: string;
        ssrManifest?: Record<string, string[]>;
      };
      expect(assets.clientEntry).toBe("/@id/__x00__virtual:vinext-client-entry");
      expect(assets.ssrManifest?.[fixture.appPath]).toEqual([
        "styles/aliased.css",
        ...fixture.appManifestAssets,
      ]);
      expect(assets.ssrManifest?.[fixture.pagePath]).toEqual(fixture.pageManifestAssets);
      expect(assets.ssrManifest?.[fixture.isrPagePath]).toEqual(fixture.isrManifestAssets);
      expect(assets.ssrManifest?.[fixture.errorPagePath]).toEqual(fixture.errorManifestAssets);
      expect(Object.values(assets.ssrManifest ?? {}).flat()).not.toContain(
        "styles/type-only.module.css",
      );
      expect(Object.values(assets.ssrManifest ?? {}).flat()).not.toContain("styles/query.css");
    } finally {
      await testServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("dev Pages client assets expose virtual CSS added by client transforms", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-virtual-css-"));
    fs.mkdirSync(path.join(tmpDir, "pages"), { recursive: true });
    fs.symlinkSync(path.join(process.cwd(), "node_modules"), path.join(tmpDir, "node_modules"));
    const pagePath = path.join(tmpDir, "pages", "index.tsx");
    fs.writeFileSync(
      pagePath,
      'export default function Home() { return <div className="virtual-css-test">Virtual CSS</div>; }\n',
    );

    const virtualCssId = "\0virtual:generated-pages-style.css";
    const realTmpDir = fs.realpathSync.native(tmpDir);
    const testServer = await createServer({
      root: realTmpDir,
      cacheDir: testCacheDir(realTmpDir),
      configFile: false,
      plugins: [
        {
          name: "test:generated-pages-css",
          resolveId(id) {
            const [cleanId, query] = id.split("?", 2);
            if (cleanId === "virtual:generated-pages-style.css" || cleanId === virtualCssId) {
              return query ? `${virtualCssId}?${query}` : virtualCssId;
            }
          },
          load(id) {
            if (id.split("?", 1)[0] === virtualCssId) {
              return ".virtual-css-test { color: rgb(12, 34, 56); }\n";
            }
          },
          transform(code, id) {
            if (id.split("?", 1)[0].endsWith("/pages/index.tsx")) {
              return `${code}\nimport "virtual:generated-pages-style.css";`;
            }
          },
        },
        vinext({ appDir: realTmpDir }),
      ],
      base: "/docs/",
      server: { port: 0, cors: false },
      logLevel: "silent",
    });

    try {
      await testServer.listen();
      const addr = testServer.httpServer?.address();
      if (!addr || typeof addr !== "object") throw new Error("Expected dev server address");

      const res = await fetch(`http://localhost:${addr.port}/docs/`);
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(html).toContain("Virtual CSS");
      const virtualStylesheetHref = getStylesheetHrefs(html).find((href) =>
        href.includes("generated-pages-style.css"),
      );
      expect(virtualStylesheetHref).toBeDefined();
      expect(virtualStylesheetHref).toMatch(/^\/docs\//);

      const stylesheetRes = await fetch(`http://localhost:${addr.port}${virtualStylesheetHref}`, {
        headers: { accept: "text/css,*/*;q=0.1" },
      });
      expect(stylesheetRes.status).toBe(200);
      expect(stylesheetRes.headers.get("content-type")).toContain("text/css");
      expect(await stylesheetRes.text()).toContain("rgb(12, 34, 56)");
    } finally {
      await testServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("dev Pages repeated GSP renders keep initial stylesheet links", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-app-css-isr-"));
    const fixture = writePagesAppGlobalCssFixture(tmpDir);
    const testServer = await createServer({
      root: tmpDir,
      cacheDir: testCacheDir(tmpDir),
      configFile: false,
      plugins: [vinext({ appDir: tmpDir })],
      server: { port: 0, cors: false },
      logLevel: "silent",
    });

    try {
      await testServer.listen();
      const addr = testServer.httpServer?.address();
      if (!addr || typeof addr !== "object") throw new Error("Expected dev server address");
      const baseUrl = `http://localhost:${addr.port}`;

      const firstRes = await fetch(`${baseUrl}/isr`);
      const firstHtml = await firstRes.text();
      expect(firstRes.status).toBe(200);
      expect(firstRes.headers.get("x-vinext-cache")).toBeNull();
      expect(firstRes.headers.get("cache-control")).toBe("no-store");
      expect(firstHtml).toContain("Global CSS ISR Test");
      for (const href of fixture.isrDevStylesheetHrefs) {
        expect(getStylesheetHrefs(firstHtml)).toContain(href);
      }

      const secondRes = await fetch(`${baseUrl}/isr`);
      const secondHtml = await secondRes.text();
      expect(secondRes.status).toBe(200);
      expect(secondRes.headers.get("x-vinext-cache")).toBeNull();
      expect(secondRes.headers.get("cache-control")).toBe("no-store");
      expect(secondHtml).toContain("Global CSS ISR Test");
      for (const href of fixture.isrDevStylesheetHrefs) {
        expect(getStylesheetHrefs(secondHtml)).toContain(href);
      }
    } finally {
      await testServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("dev Pages custom error HTML includes _app and error page stylesheet links", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-app-css-error-"));
    const fixture = writePagesAppGlobalCssFixture(tmpDir);
    fs.writeFileSync(
      path.join(tmpDir, "pages", "_error.tsx"),
      "export default function ErrorPage() { return <p>Custom error</p>; }\n",
    );
    const testServer = await createServer({
      root: tmpDir,
      cacheDir: testCacheDir(tmpDir),
      configFile: false,
      plugins: [vinext({ appDir: tmpDir })],
      server: { port: 0, cors: false },
      logLevel: "silent",
    });

    try {
      await testServer.listen();
      const addr = testServer.httpServer?.address();
      if (!addr || typeof addr !== "object") throw new Error("Expected dev server address");

      const res = await fetch(`http://localhost:${addr.port}/missing-page`);
      const html = await res.text();
      expect(res.status).toBe(404);
      expect(html).toContain("Global CSS Error Test");
      const scriptPath = getHtmlProxyScriptPath(html);
      expect(scriptPath).toBeTruthy();
      const hydrationScript = await (
        await fetch(`http://localhost:${addr.port}${scriptPath}`)
      ).text();
      expect(hydrationScript).toContain('"/_error": () => loadDevPage(');
      expect(hydrationScript).toContain("_error.tsx");
      const stylesheetHrefs = getStylesheetHrefs(html);
      for (const href of fixture.errorDevStylesheetHrefs) {
        expect(stylesheetHrefs).toContain(href);
      }
    } finally {
      await testServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("dev Pages _app stylesheet links use basePath source URLs, not assetPrefix build URLs", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-app-css-prefix-"));
    const fixture = writePagesAppGlobalCssFixture(tmpDir);
    fs.writeFileSync(
      path.join(tmpDir, "next.config.mjs"),
      `export default { basePath: "/docs", assetPrefix: "/cdn" };\n`,
    );
    const testServer = await createServer({
      root: tmpDir,
      cacheDir: testCacheDir(tmpDir),
      configFile: false,
      plugins: [vinext({ appDir: tmpDir })],
      server: { port: 0, cors: false },
      logLevel: "silent",
    });

    try {
      await testServer.listen();
      const addr = testServer.httpServer?.address();
      if (!addr || typeof addr !== "object") throw new Error("Expected dev server address");

      const res = await fetch(`http://localhost:${addr.port}/docs/`);
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(html).toContain("Global CSS Pages Test");
      const stylesheetHrefs = getStylesheetHrefs(html);
      for (const href of fixture.devStylesheetHrefs.map((value) => `/docs${value}`)) {
        expect(stylesheetHrefs).toContain(href);
        const stylesheetRes = await fetch(`http://localhost:${addr.port}${href}`, {
          headers: { accept: "text/css,*/*;q=0.1" },
        });
        expect(stylesheetRes.status).toBe(200);
        expect(stylesheetRes.headers.get("content-type")).toContain("text/css");
      }
      for (const href of fixture.devStylesheetHrefs) {
        expect(stylesheetHrefs).not.toContain(href);
      }
      expect(stylesheetHrefs.some((href) => href.startsWith("/cdn/"))).toBe(false);
      expect(stylesheetHrefs.some((href) => href.startsWith("/docs/cdn/"))).toBe(false);
    } finally {
      await testServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("dev Pages _app stylesheet metadata updates when _app imports change", async () => {
    const tmpDir = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-app-css-hmr-")),
    );
    const fixture = writePagesAppGlobalCssFixture(tmpDir);
    const appPath = fixture.appPath;
    const testServer = await createServer({
      root: tmpDir,
      cacheDir: testCacheDir(tmpDir),
      configFile: false,
      plugins: [vinext({ appDir: tmpDir })],
      server: { port: 0, cors: false },
      logLevel: "silent",
    });

    try {
      await testServer.listen();
      const addr = testServer.httpServer?.address();
      if (!addr || typeof addr !== "object") throw new Error("Expected dev server address");
      const baseUrl = `http://localhost:${addr.port}`;

      const firstHtml = await (await fetch(`${baseUrl}/`)).text();
      expect(getStylesheetHrefs(firstHtml)).toContain("/styles/global%20style.css");
      expect(getStylesheetHrefs(firstHtml)).not.toContain("/styles/late.css");

      fs.writeFileSync(path.join(tmpDir, "styles", "late.css"), ".late-css { color: green; }\n");
      fs.writeFileSync(
        appPath,
        'import "@/styles/global style.css";\n' +
          'import "@/styles/late.css";\n' +
          "export default function App({ Component, pageProps }: any) {\n" +
          "  return <Component {...pageProps} />;\n" +
          "}\n",
      );
      testServer.watcher.emit("change", appPath);

      const secondHtml = await (await fetch(`${baseUrl}/`)).text();
      const secondHrefs = getStylesheetHrefs(secondHtml);
      expect(secondHrefs).toContain("/styles/global%20style.css");
      expect(secondHrefs).toContain("/styles/late.css");

      const assetsModule = await testServer.ssrLoadModule("virtual:vinext-pages-client-assets");
      const assets = assetsModule.default as {
        ssrManifest?: Record<string, string[]>;
      };
      expect(assets.ssrManifest?.[appPath]).toEqual(["styles/global style.css", "styles/late.css"]);
    } finally {
      await testServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("dev Pages _app stylesheet metadata updates when transitive imports change", async () => {
    const tmpDir = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-app-css-transitive-")),
    );
    const fixture = writePagesAppGlobalCssFixture(tmpDir);
    const transitivePath = path.join(tmpDir, "lib", "transitive.ts");
    const testServer = await createServer({
      root: tmpDir,
      cacheDir: testCacheDir(tmpDir),
      configFile: false,
      plugins: [vinext({ appDir: tmpDir })],
      server: { port: 0, cors: false },
      logLevel: "silent",
    });

    try {
      await testServer.listen();
      const addr = testServer.httpServer?.address();
      if (!addr || typeof addr !== "object") throw new Error("Expected dev server address");
      const baseUrl = `http://localhost:${addr.port}`;

      const firstHtml = await (await fetch(`${baseUrl}/`)).text();
      expect(getStylesheetHrefs(firstHtml)).toContain("/styles/transitive.module.css");
      expect(getStylesheetHrefs(firstHtml)).not.toContain("/styles/late-transitive.module.css");

      fs.writeFileSync(
        path.join(tmpDir, "styles", "late-transitive.module.css"),
        ".lateTransitiveText { color: green; }\n",
      );
      fs.writeFileSync(
        transitivePath,
        'import transitiveStyles from "../styles/transitive.module.css";\n' +
          'import lateStyles from "../styles/late-transitive.module.css";\n' +
          "export const transitiveClassName = `${transitiveStyles.transitiveText} ${lateStyles.lateTransitiveText}`;\n",
      );
      testServer.watcher.emit("change", transitivePath);

      const secondHtml = await (await fetch(`${baseUrl}/`)).text();
      const secondHrefs = getStylesheetHrefs(secondHtml);
      expect(secondHrefs).toContain("/styles/transitive.module.css");
      expect(secondHrefs).toContain("/styles/late-transitive.module.css");

      const assetsModule = await testServer.ssrLoadModule("virtual:vinext-pages-client-assets");
      const assets = assetsModule.default as {
        ssrManifest?: Record<string, string[]>;
      };
      expect(assets.ssrManifest?.[fixture.appPath]).toEqual([
        "styles/global style.css",
        "styles/app.module.css",
        "styles/transitive.module.css",
        "styles/late-transitive.module.css",
      ]);
    } finally {
      await testServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("dev Pages client assets re-resolve only edited modules until tsconfig.json changes", async () => {
    const tmpDir = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-app-css-reuse-")),
    );
    const fixture = writePagesAppGlobalCssFixture(tmpDir);
    // The assets module resolves each import of the modules it reads.
    const resolveImporters: string[] = [];
    const testServer = await createServer({
      root: tmpDir,
      cacheDir: testCacheDir(tmpDir),
      configFile: false,
      plugins: [
        {
          name: "record-resolve-importers",
          enforce: "pre",
          resolveId(_source, importer) {
            if (importer) resolveImporters.push(toSlash(importer));
            return null;
          },
        },
        vinext({ appDir: tmpDir }),
      ],
      server: { port: 0, cors: false },
      logLevel: "silent",
    });
    const readAppManifest = async () => {
      const assetsModule = await testServer.ssrLoadModule("virtual:vinext-pages-client-assets");
      return (assetsModule.default as { ssrManifest?: Record<string, string[]> }).ssrManifest?.[
        fixture.appPath
      ];
    };
    const resolvedFrom = (file: string) =>
      resolveImporters.some((importer) => importer.endsWith(file));

    try {
      expect(await readAppManifest()).toEqual(fixture.appManifestAssets);
      expect(resolvedFrom("/lib/transitive.ts")).toBe(true);

      resolveImporters.length = 0;
      fs.writeFileSync(fixture.appPath, fs.readFileSync(fixture.appPath, "utf-8") + "\n");
      testServer.watcher.emit("change", fixture.appPath);

      expect(await readAppManifest()).toEqual(fixture.appManifestAssets);
      expect(resolvedFrom("/pages/_app.tsx")).toBe(true);
      expect(resolvedFrom("/lib/reexport.ts")).toBe(false);
      expect(resolvedFrom("/lib/transitive.ts")).toBe(false);

      // Like Vite, which invalidates every module when a tsconfig.json changes.
      resolveImporters.length = 0;
      testServer.watcher.emit("change", path.join(tmpDir, "tsconfig.json"));

      expect(await readAppManifest()).toEqual(fixture.appManifestAssets);
      expect(resolvedFrom("/lib/transitive.ts")).toBe(true);
    } finally {
      await testServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("dev Pages client assets follow an imported stylesheet being created and deleted", async () => {
    // Module ids are real paths, so run from a symlinked root, where the
    // watcher reports other paths.
    const realDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-app-css-created-"));
    const linkDir = `${realDir}-link`;
    fs.symlinkSync(realDir, linkDir);
    const fixture = writePagesAppGlobalCssFixture(linkDir);
    const latePath = path.join(linkDir, "styles", "late.css");
    fs.writeFileSync(
      path.join(linkDir, "lib", "transitive.ts"),
      'import "../styles/late.css";\n' +
        'import transitiveStyles from "../styles/transitive.module.css";\n' +
        "export const transitiveClassName = transitiveStyles.transitiveText;\n",
    );
    const testServer = await createServer({
      root: linkDir,
      cacheDir: testCacheDir(linkDir),
      configFile: false,
      plugins: [vinext({ appDir: linkDir })],
      server: { port: 0, cors: false },
      logLevel: "silent",
    });
    // vinext resolves the root through symlinks like Vite, so routes are keyed by real path.
    const realAppPath = toSlash(fs.realpathSync.native(fixture.appPath));
    const readAppManifest = async () => {
      const assetsModule = await testServer.ssrLoadModule("virtual:vinext-pages-client-assets");
      return (assetsModule.default as { ssrManifest?: Record<string, string[]> }).ssrManifest?.[
        realAppPath
      ];
    };

    try {
      expect(await readAppManifest()).toEqual(fixture.appManifestAssets);

      fs.writeFileSync(latePath, ".late-css { color: green; }\n");
      testServer.watcher.emit("add", latePath);
      expect(await readAppManifest()).toEqual([
        "styles/global style.css",
        "styles/app.module.css",
        "styles/late.css",
        "styles/transitive.module.css",
      ]);

      fs.rmSync(latePath);
      testServer.watcher.emit("unlink", latePath);
      expect(await readAppManifest()).toEqual(fixture.appManifestAssets);
    } finally {
      await testServer.close();
      fs.rmSync(linkDir);
      fs.rmSync(realDir, { recursive: true, force: true });
    }
  });

  it("dev Pages client assets follow an imported stylesheet symlink being retargeted", async () => {
    const tmpDir = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-app-css-retarget-")),
    );
    const fixture = writePagesAppGlobalCssFixture(tmpDir);
    const themePath = path.join(tmpDir, "styles", "theme.css");
    fs.mkdirSync(path.join(tmpDir, "themes"));
    fs.writeFileSync(path.join(tmpDir, "themes", "light.css"), ".light { color: white; }\n");
    fs.writeFileSync(path.join(tmpDir, "themes", "dark.css"), ".dark { color: black; }\n");
    fs.symlinkSync(path.join(tmpDir, "themes", "light.css"), themePath);
    fs.writeFileSync(
      path.join(tmpDir, "lib", "transitive.ts"),
      'import "../styles/theme.css";\n' +
        'import transitiveStyles from "../styles/transitive.module.css";\n' +
        "export const transitiveClassName = transitiveStyles.transitiveText;\n",
    );
    const testServer = await createServer({
      root: tmpDir,
      cacheDir: testCacheDir(tmpDir),
      configFile: false,
      plugins: [vinext({ appDir: tmpDir })],
      server: { port: 0, cors: false },
      logLevel: "silent",
    });
    const readAppManifest = async () => {
      const assetsModule = await testServer.ssrLoadModule("virtual:vinext-pages-client-assets");
      return (assetsModule.default as { ssrManifest?: Record<string, string[]> }).ssrManifest?.[
        fixture.appPath
      ];
    };

    try {
      expect(await readAppManifest()).toContain("themes/light.css");

      fs.rmSync(themePath);
      testServer.watcher.emit("unlink", themePath);
      fs.symlinkSync(path.join(tmpDir, "themes", "dark.css"), themePath);
      testServer.watcher.emit("add", themePath);

      const manifest = await readAppManifest();
      expect(manifest).toContain("themes/dark.css");
      expect(manifest).not.toContain("themes/light.css");
    } finally {
      await testServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("dev Pages client assets do not treat Less as a built-in Next.js stylesheet", async () => {
    // Next.js built-in CSS rules cover css/scss/sass, not less:
    // .nextjs-ref/packages/next/src/build/webpack/config/blocks/css/index.ts regexLikeCss.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-less-css-"));
    fs.mkdirSync(path.join(tmpDir, "pages"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "styles"), { recursive: true });
    fs.symlinkSync(path.join(process.cwd(), "node_modules"), path.join(tmpDir, "node_modules"));
    fs.writeFileSync(path.join(tmpDir, "styles", "site.less"), ".lessText { color: red; }\n");
    const appPath = path.join(tmpDir, "pages", "_app.tsx");
    fs.writeFileSync(
      appPath,
      'import "@/styles/site.less";\n' +
        "export default function App({ Component, pageProps }: any) {\n" +
        "  return <Component {...pageProps} />;\n" +
        "}\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, "pages", "index.tsx"),
      "export default function Home() { return <div>Less should not be linked</div>; }\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["./*"] } } }, null, 2),
    );
    const testServer = await createServer({
      root: tmpDir,
      cacheDir: testCacheDir(tmpDir),
      configFile: false,
      plugins: [vinext({ appDir: tmpDir })],
      server: { port: 0, cors: false },
      logLevel: "silent",
    });

    try {
      const assetsModule = await testServer.ssrLoadModule("virtual:vinext-pages-client-assets");
      const assets = assetsModule.default as {
        ssrManifest?: Record<string, string[]>;
      };
      expect(assets.ssrManifest?.[appPath.split(path.sep).join("/")]).toBeUndefined();
      expect(Object.values(assets.ssrManifest ?? {}).flat()).not.toContain("styles/site.less");
    } finally {
      await testServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("dev Pages client assets resolve shimmed next/* imports through vinext", async () => {
    // The stylesheet walker resolves from vinext's own load hook. Skipping
    // vinext's resolveId there resolved next/navigation to real Next.js, which
    // a server dep optimizer with discovery (the Cloudflare Worker) then
    // registered and re-bundled mid-startup.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-shim-assets-"));
    fs.mkdirSync(path.join(tmpDir, "pages"), { recursive: true });
    fs.symlinkSync(path.join(process.cwd(), "node_modules"), path.join(tmpDir, "node_modules"));
    fs.writeFileSync(
      path.join(tmpDir, "pages", "_app.tsx"),
      'import { usePathname } from "next/navigation";\n' +
        "export default function App({ Component, pageProps }: any) {\n" +
        "  usePathname();\n" +
        "  return <Component {...pageProps} />;\n" +
        "}\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, "pages", "index.tsx"),
      "export default function Home() { return <div>Home</div>; }\n",
    );
    const testServer = await createServer({
      root: tmpDir,
      cacheDir: testCacheDir(tmpDir),
      configFile: false,
      plugins: [vinext({ appDir: tmpDir })],
      environments: { ssr: { optimizeDeps: { noDiscovery: false } } },
      server: { port: 0, cors: false },
      logLevel: "silent",
    });

    try {
      await testServer.ssrLoadModule("virtual:vinext-pages-client-assets");
      const depsOptimizer = testServer.environments.ssr.depsOptimizer;
      expect(depsOptimizer).toBeDefined();
      expect(Object.keys(depsOptimizer!.metadata.discovered)).not.toContain("next/navigation");
      expect(Object.keys(depsOptimizer!.metadata.optimized)).not.toContain("next/navigation");
    } finally {
      await testServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("dev Pages dependency metadata reuses exact module ids", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-shared-assets-"));
    fs.mkdirSync(path.join(tmpDir, "lib"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "styles"), { recursive: true });
    const sharedPath = path.join(tmpDir, "lib", "shared.ts");
    const stylesheetPath = path.join(tmpDir, "styles", "shared.module.css");
    fs.writeFileSync(
      sharedPath,
      'import styles from "../styles/shared.module.css";\n' +
        "export const sharedClassName = styles.shared;\n",
    );
    fs.writeFileSync(stylesheetPath, ".shared { color: red; }\n");

    const collect = vi.fn(async (moduleId: string) => {
      const cleanModulePath = moduleId.split("?", 1)[0];
      const source = fs.readFileSync(cleanModulePath, "utf8");
      return source.includes("../styles/shared.module.css")
        ? [{ type: "stylesheet", asset: "styles/shared.module.css" }]
        : [];
    });
    const getModuleDependencies = createModuleDependencyCache(collect);

    try {
      const first = getModuleDependencies(sharedPath);
      expect(getModuleDependencies(sharedPath)).toBe(first);
      await expect(first).resolves.toEqual([
        { type: "stylesheet", asset: "styles/shared.module.css" },
      ]);
      expect(collect).toHaveBeenCalledTimes(1);

      await getModuleDependencies(`${sharedPath}?variant=a`);
      expect(collect).toHaveBeenCalledTimes(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("production Pages asset tags include _app stylesheet assets for the same graph", async () => {
    // Dev and prod should get their initial blocking CSS from the same concept:
    // the Pages `_app` entry graph that Next.js includes in every document.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-app-css-prod-"));
    const outDir = path.join(tmpDir, "dist");
    const fixture = writePagesAppGlobalCssFixture(tmpDir);

    try {
      await buildPagesFixtureToOutDir(tmpDir, outDir);
      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const prodServer = unwrapStartedProdServer(
        await startProdServer({
          port: 0,
          host: "127.0.0.1",
          outDir,
          noCompression: true,
        }),
      );

      try {
        const addr = prodServer.address() as { port: number };
        const baseUrl = `http://127.0.0.1:${addr.port}`;
        const res = await fetch(`${baseUrl}/`);
        const html = await res.text();
        expect(res.status).toBe(200);
        expect(html).toContain("Global CSS Pages Test");

        const stylesheetHrefs = getStylesheetHrefs(html);
        expect(stylesheetHrefs.length).toBeGreaterThan(0);

        const cssText = (
          await Promise.all(
            stylesheetHrefs.map(async (href) => {
              const stylesheetRes = await fetch(`${baseUrl}${href}`);
              expect(stylesheetRes.status).toBe(200);
              return stylesheetRes.text();
            }),
          )
        ).join("\n");
        const compactCssText = cssText.replace(/\s+/g, "");
        for (const marker of fixture.cssMarkers) {
          expect(compactCssText).toContain(marker.replace(/\s+/g, ""));
        }
        expect(compactCssText).not.toContain("border-bottom-width:23px");
      } finally {
        await new Promise<void>((resolve) => prodServer.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Issue #1329 — `window.next = { version, router, ... }` must be exposed
  // before the Next.js deploy test suite can run `next.router.push(...)`
  // via `browser.eval()`. The installer (shims/router.ts → installWindowNext)
  // only runs once next/router is imported, so the client entry must
  // statically import next/router at the top, not lazily inside hydrate().
  //
  // Mirrors Next.js: .nextjs-ref/packages/next/src/client/next.ts (line 5),
  // which statically imports the router from './' before initialize/hydrate.
  it("client entry statically imports next/router so window.next.router is set before hydration", async () => {
    const testServer = await createServer({
      root: FIXTURE_DIR,
      cacheDir: testCacheDir(FIXTURE_DIR),
      configFile: false,
      plugins: [vinext()],
      server: { port: 0 },
      logLevel: "silent",
    });

    try {
      const resolved = await testServer.pluginContainer.resolveId("virtual:vinext-client-entry");
      expect(resolved).toBeTruthy();
      const loaded = await testServer.pluginContainer.load(resolved!.id);
      expect(loaded).toBeTruthy();
      const code = typeof loaded === "string" ? loaded : ((loaded as any)?.code ?? "");

      // Static import — module-level side effect installs window.next.router.
      expect(code).toMatch(
        /^import\s+Router,\s*\{[^}]*\bwrapWithRouterContext\b[^}]*\}\s+from\s+["']next\/router["']/m,
      );

      // Defense-in-depth: the original lazy `await import("next/router")`
      // inside hydrate() must NOT remain, otherwise the static import is
      // dead-code and the side effect can be tree-shaken or deferred.
      expect(code).not.toMatch(/await\s+import\(\s*["']next\/router["']\s*\)/);
    } finally {
      await testServer.close();
    }
  });

  it("does not force full reload for shared App Router code in hybrid apps", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-hybrid-pages-assets-hmr-"));
    const sharedPath = path.join(tmpDir, "lib", "shared.ts");
    fs.mkdirSync(path.join(tmpDir, "app"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "pages"), { recursive: true });
    fs.mkdirSync(path.dirname(sharedPath), { recursive: true });
    fs.symlinkSync(path.join(process.cwd(), "node_modules"), path.join(tmpDir, "node_modules"));
    fs.writeFileSync(sharedPath, 'export const shared = "shared";\n');
    fs.writeFileSync(
      path.join(tmpDir, "app", "layout.tsx"),
      "export default function RootLayout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, "app", "page.tsx"),
      'import { shared } from "../lib/shared";\n' +
        "export default function AppPage() { return <div>{shared}</div>; }\n",
    );
    fs.writeFileSync(path.join(tmpDir, "pages", "_app.tsx"), PAGES_APP_COMPONENT);
    fs.writeFileSync(
      path.join(tmpDir, "pages", "index.tsx"),
      'import { shared } from "../lib/shared";\n' +
        "export default function Home() { return <div>{shared}</div>; }\n",
    );

    const testServer = await createServer({
      root: tmpDir,
      cacheDir: testCacheDir(tmpDir),
      configFile: false,
      plugins: [vinext({ appDir: tmpDir })],
      server: { port: 0, cors: false },
      logLevel: "silent",
    });
    const wsSend = vi.spyOn(testServer.ws, "send");
    const clientHotSend = vi.spyOn(testServer.environments.client.hot, "send");

    try {
      const pagesPlugin = testServer.config.plugins.find(
        (plugin): plugin is any => plugin.name === "vinext:pages-router",
      );
      expect(pagesPlugin).toBeDefined();
      const hotUpdate = pagesPlugin.hotUpdate;
      expect(hotUpdate).toBeDefined();
      expect(hotUpdate).toMatchObject({ order: "post" });
      const hotUpdateResult =
        typeof hotUpdate === "function"
          ? await hotUpdate.call(pagesPlugin, {
              file: sharedPath,
              server: testServer,
              modules: [{ id: sharedPath }],
            })
          : await hotUpdate.handler.call(pagesPlugin, {
              file: sharedPath,
              server: testServer,
              modules: [{ id: sharedPath }],
            });

      expect(hotUpdateResult).toBeUndefined();
      expect(wsSend).not.toHaveBeenCalledWith({ type: "full-reload" });
      expect(clientHotSend).not.toHaveBeenCalledWith({ type: "full-reload" });
    } finally {
      wsSend.mockRestore();
      clientHotSend.mockRestore();
      await testServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not force full reload for Pages Router Fast Refresh updates", async () => {
    // Ported from Next.js:
    // test/development/pages-dir/custom-app-hmr/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/development/pages-dir/custom-app-hmr/index.test.ts
    const tmpDir = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-fast-refresh-")),
    );
    const sharedPath = path.join(tmpDir, "lib", "shared.ts");
    const appPath = path.join(tmpDir, "pages", "_app.tsx");
    const pagePath = path.join(tmpDir, "pages", "index.tsx");
    fs.mkdirSync(path.join(tmpDir, "pages"), { recursive: true });
    fs.mkdirSync(path.dirname(sharedPath), { recursive: true });
    fs.symlinkSync(path.join(process.cwd(), "node_modules"), path.join(tmpDir, "node_modules"));
    fs.writeFileSync(sharedPath, 'export const shared = "shared";\n');
    fs.writeFileSync(appPath, PAGES_APP_COMPONENT);
    fs.writeFileSync(
      pagePath,
      'import { shared } from "../lib/shared";\n' +
        "export default function Home() { return <div>{shared}</div>; }\n",
    );

    const testServer = await createServer({
      root: tmpDir,
      cacheDir: testCacheDir(tmpDir),
      configFile: false,
      plugins: [vinext({ appDir: tmpDir })],
      server: { port: 0, cors: false },
      logLevel: "silent",
    });
    const wsSend = vi.spyOn(testServer.ws, "send");
    const clientHotSend = vi.spyOn(testServer.environments.client.hot, "send");

    try {
      const pagesPlugin = testServer.config.plugins.find(
        (plugin): plugin is any => plugin.name === "vinext:pages-router",
      );
      expect(pagesPlugin).toBeDefined();
      const hotUpdate = pagesPlugin.hotUpdate;
      expect(hotUpdate).toBeDefined();

      for (const file of [sharedPath, appPath, pagePath]) {
        const hotUpdateResult =
          typeof hotUpdate === "function"
            ? await hotUpdate.call(pagesPlugin, {
                file,
                server: testServer,
                modules: [{ id: file }],
              })
            : await hotUpdate.handler.call(pagesPlugin, {
                file,
                server: testServer,
                modules: [{ id: file }],
              });

        expect(hotUpdateResult).toBeUndefined();
      }

      expect(wsSend).not.toHaveBeenCalledWith({ type: "full-reload" });
      expect(clientHotSend).not.toHaveBeenCalledWith({ type: "full-reload" });

      const ssrModule = testServer.environments.ssr.moduleGraph.createFileOnlyEntry(pagePath);
      const invalidateModule = vi.spyOn(
        testServer.environments.ssr.moduleGraph,
        "invalidateModule",
      );
      const ssrHotUpdateResult =
        typeof hotUpdate === "function"
          ? await hotUpdate.call(
              { environment: testServer.environments.ssr },
              {
                type: "update",
                file: pagePath,
                timestamp: Date.now(),
                modules: [ssrModule],
                read: () => fs.readFileSync(pagePath, "utf8"),
                server: testServer,
              },
            )
          : await hotUpdate.handler.call(
              { environment: testServer.environments.ssr },
              {
                type: "update",
                file: pagePath,
                timestamp: Date.now(),
                modules: [ssrModule],
                read: () => fs.readFileSync(pagePath, "utf8"),
                server: testServer,
              },
            );

      expect(ssrHotUpdateResult).toEqual([]);
      expect(invalidateModule).toHaveBeenCalledWith(
        ssrModule,
        expect.any(Set),
        expect.any(Number),
        true,
      );

      wsSend.mockClear();
      testServer.watcher.emit("add", pagePath);
      testServer.watcher.emit("unlink", pagePath);
      expect(wsSend).toHaveBeenCalledTimes(2);
      expect(wsSend).toHaveBeenNthCalledWith(1, { type: "full-reload" });
      expect(wsSend).toHaveBeenNthCalledWith(2, { type: "full-reload" });
    } finally {
      wsSend.mockRestore();
      clientHotSend.mockRestore();
      await testServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Plugin config", () => {
  it("uses inline nextConfig instead of root next.config and warns once", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-inline-config-"));
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "pages", "index.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "next.config.mjs"),
      `export default { basePath: "/disk", env: { CONFIG_SOURCE: "disk" } };`,
    );

    try {
      const plugins = vinext({
        nextConfig: {
          basePath: "/inline",
          env: { CONFIG_SOURCE: "inline" },
        },
      }) as any[];
      const configPlugin = plugins.find((p) => p.name === "vinext:config");
      expect(configPlugin).toBeDefined();

      const result = await configPlugin.config(
        { root: tmpDir, plugins: [] },
        { command: "serve", mode: "development" },
      );

      expect(result.base).toBe("/inline/");
      expect(result.define["process.env.CONFIG_SOURCE"]).toBe(JSON.stringify("inline"));
      expect(consoleWarn).toHaveBeenCalledWith(
        expect.stringContaining("vinext({ nextConfig }) overrides next.config.mjs"),
      );
    } finally {
      consoleWarn.mockRestore();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("passes the current phase to inline function-form nextConfig", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-inline-phase-"));

    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "pages", "index.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );

    try {
      const buildPlugins = vinext({
        nextConfig: async (phase) => ({ env: { RECEIVED_PHASE: phase } }),
      }) as any[];
      const buildConfigPlugin = buildPlugins.find((p) => p.name === "vinext:config");
      expect(buildConfigPlugin).toBeDefined();

      const buildResult = await buildConfigPlugin.config(
        { root: tmpDir, plugins: [] },
        { command: "build", mode: "production" },
      );

      expect(buildResult.define["process.env.RECEIVED_PHASE"]).toBe(
        JSON.stringify(PHASE_PRODUCTION_BUILD),
      );

      const servePlugins = vinext({
        nextConfig: (phase) => ({ env: { RECEIVED_PHASE: phase } }),
      }) as any[];
      const serveConfigPlugin = servePlugins.find((p) => p.name === "vinext:config");
      expect(serveConfigPlugin).toBeDefined();

      const serveResult = await serveConfigPlugin.config(
        { root: tmpDir, plugins: [] },
        { command: "serve", mode: "development" },
      );

      expect(serveResult.define["process.env.RECEIVED_PHASE"]).toBe(
        JSON.stringify(PHASE_DEVELOPMENT_SERVER),
      );
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("injects an opaque App Router RSC compatibility ID instead of the raw build ID", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-rsc-compat-id-"));
    const buildId = "release-2026-05-15";
    const previousSharedRscBuildIdentity = process.env.__VINEXT_SHARED_RSC_BUILD_IDENTITY;
    delete process.env.__VINEXT_SHARED_RSC_BUILD_IDENTITY;

    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "pages", "index.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );

    try {
      const plugins = vinext({
        nextConfig: {
          generateBuildId: () => buildId,
        },
      }) as any[];
      const configPlugin = plugins.find((p) => p.name === "vinext:config");
      expect(configPlugin).toBeDefined();

      // The compatibility ID and the per-build identity are server-only; the
      // browser bundle gets "".
      const readServerDefine = (vinextPlugins: any[], name: string) =>
        serverDefinesWithBuildValues(vinextPlugins).configEnvironment!(
          "rsc",
          {},
          { command: "build" },
        )!.define![`process.env.${name}`];
      const readServerRscBuildIdentity = (vinextPlugins: any[]) =>
        readServerDefine(vinextPlugins, "__VINEXT_RSC_BUILD_IDENTITY");
      const result = await configPlugin.config(
        { root: tmpDir, plugins: [] },
        { command: "build", mode: "production" },
      );
      const rscBuildIdentity = readServerRscBuildIdentity(plugins);
      const rscCompatibilityId = readServerDefine(plugins, "__VINEXT_RSC_COMPATIBILITY_ID");
      const repeatedResult = await configPlugin.config(
        { root: tmpDir, plugins: [] },
        { command: "build", mode: "production" },
      );

      expect(readServerDefine(plugins, "__VINEXT_BUILD_ID")).toBe(JSON.stringify(buildId));
      expect(result.define["process.env.__VINEXT_BUILD_ID"]).toBe("undefined");
      expect(rscCompatibilityId).not.toBe(JSON.stringify(buildId));
      expect(JSON.parse(rscCompatibilityId)).toMatch(/^[0-9a-f-]{36}$/);
      expect(readServerDefine(plugins, "__VINEXT_RSC_COMPATIBILITY_ID")).toBe(rscCompatibilityId);
      expect(result.define["process.env.__VINEXT_RSC_COMPATIBILITY_ID"]).toBe('""');
      expect(repeatedResult.define["process.env.__VINEXT_RSC_COMPATIBILITY_ID"]).toBe('""');
      expect(result.define["process.env.__VINEXT_RSC_BUILD_IDENTITY"]).toBe('""');
      expect(JSON.parse(rscBuildIdentity)).toMatch(/^[0-9a-f]{32}$/);
      expect(repeatedResult.define["process.env.__VINEXT_RSC_BUILD_IDENTITY"]).toBe('""');
      expect(readServerRscBuildIdentity(plugins)).toBe(rscBuildIdentity);

      const nextBuildPlugins = vinext({
        nextConfig: { generateBuildId: () => buildId },
      }) as any[];
      const nextBuildConfigPlugin = nextBuildPlugins.find((p) => p.name === "vinext:config");
      await nextBuildConfigPlugin.config(
        { root: tmpDir, plugins: [] },
        { command: "build", mode: "production" },
      );
      expect(readServerDefine(nextBuildPlugins, "__VINEXT_BUILD_ID")).toBe(JSON.stringify(buildId));
      expect(readServerRscBuildIdentity(nextBuildPlugins)).not.toBe(rscBuildIdentity);
    } finally {
      if (previousSharedRscBuildIdentity === undefined) {
        delete process.env.__VINEXT_SHARED_RSC_BUILD_IDENTITY;
      } else {
        process.env.__VINEXT_SHARED_RSC_BUILD_IDENTITY = previousSharedRscBuildIdentity;
      }
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("uses deploymentId as the App Router RSC compatibility ID when configured", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-rsc-deployment-id-"));

    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "pages", "index.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );

    try {
      const plugins = vinext({
        nextConfig: {
          deploymentId: "public-deployment-id",
          generateBuildId: () => "release-2026-05-15",
        },
      }) as any[];
      const configPlugin = plugins.find((p) => p.name === "vinext:config");
      expect(configPlugin).toBeDefined();

      const result = await configPlugin.config(
        { root: tmpDir, plugins: [] },
        { command: "build", mode: "production" },
      );

      expect(
        serverDefinesWithBuildValues(plugins).configEnvironment!("rsc", {}, { command: "build" })!
          .define!["process.env.__VINEXT_RSC_COMPATIBILITY_ID"],
      ).toBe(JSON.stringify("public-deployment-id"));
      expect(result.define["process.env.__VINEXT_RSC_COMPATIBILITY_ID"]).toBe('""');
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("loads .env before evaluating inline function-form nextConfig", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-inline-env-"));
    const envKey = "VINEXT_INLINE_NEXT_CONFIG_ENV";
    delete process.env[envKey];

    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "pages", "index.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, ".env"), `${envKey}=loaded-before-inline-config\n`);

    try {
      const plugins = vinext({
        nextConfig: () => ({
          env: {
            INLINE_ENV_VALUE: process.env[envKey] ?? "missing",
          },
        }),
      }) as any[];
      const configPlugin = plugins.find((p) => p.name === "vinext:config");
      expect(configPlugin).toBeDefined();

      const result = await configPlugin.config(
        { root: tmpDir, plugins: [] },
        { command: "serve", mode: "development" },
      );

      expect(result.define["process.env.INLINE_ENV_VALUE"]).toBe(
        JSON.stringify("loaded-before-inline-config"),
      );
    } finally {
      delete process.env[envKey];
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("auto-injects @vitejs/plugin-react as a top-level async plugin", async () => {
    const plugins = vinext() as any[];
    const resolvedPlugins = (
      await Promise.all(
        plugins.map(async (plugin) => {
          if (plugin && typeof plugin.then === "function") {
            return await plugin;
          }
          return plugin;
        }),
      )
    ).flat();

    const hasReactPlugin = resolvedPlugins.some(
      (plugin) => plugin && typeof plugin.name === "string" && plugin.name.startsWith("vite:react"),
    );
    expect(hasReactPlugin).toBe(true);
  });

  it("throws when user double-registers react() alongside auto-registration", async () => {
    const plugins = vinext() as any[];
    const configPlugin = plugins.find((p) => p.name === "vinext:config");
    expect(configPlugin).toBeDefined();

    await configPlugin.config(
      { root: FIXTURE_DIR, plugins: [] },
      { command: "serve", mode: "development" },
    );

    await expect(
      configPlugin.configResolved({
        command: "serve",
        cacheDir: path.join(FIXTURE_DIR, "node_modules/.vite"),
        configFile: false,
        environments: {},
        plugins: [
          { name: "vite:react-babel" },
          { name: "vite:react-refresh" },
          { name: "vite:react-babel" },
          { name: "vite:react-refresh" },
        ],
      }),
    ).rejects.toThrow("Duplicate @vitejs/plugin-react detected");
  });

  it("adds resolve.dedupe for React packages to prevent dual instance errors", async () => {
    const plugins = vinext() as any[];
    const configPlugin = plugins.find((p) => p.name === "vinext:config");
    expect(configPlugin).toBeDefined();

    // Call the config hook with a minimal config
    const result = await configPlugin.config(
      { root: FIXTURE_DIR, plugins: [] },
      { command: "build", mode: "production" },
    );

    expect(result.resolve).toBeDefined();
    expect(result.resolve.dedupe).toBeDefined();
    expect(result.resolve.dedupe).toContain("react");
    expect(result.resolve.dedupe).toContain("react-dom");
    expect(result.resolve.dedupe).toContain("react/jsx-runtime");
    expect(result.resolve.dedupe).toContain("react/jsx-dev-runtime");
  });

  it("suppresses MODULE_LEVEL_DIRECTIVE warnings from the bundler", async () => {
    const plugins = vinext() as any[];
    const configPlugin = plugins.find((p) => p.name === "vinext:config");
    expect(configPlugin).toBeDefined();

    const result = await configPlugin.config(
      { root: FIXTURE_DIR, plugins: [] },
      { command: "build", mode: "production" },
    );

    expect(result.build).toBeDefined();
    const bundlerOptions = getBuildBundlerOptions(result);
    expect(bundlerOptions).toBeDefined();
    expect(bundlerOptions.onwarn).toBeDefined();

    const defaultHandler = vi.fn();

    // "use client" MODULE_LEVEL_DIRECTIVE warnings should be silenced
    bundlerOptions.onwarn(
      { code: "MODULE_LEVEL_DIRECTIVE", message: '"use client" was ignored' },
      defaultHandler,
    );
    expect(defaultHandler).not.toHaveBeenCalled();

    // "use server" MODULE_LEVEL_DIRECTIVE warnings should be silenced
    bundlerOptions.onwarn(
      { code: "MODULE_LEVEL_DIRECTIVE", message: '"use server" was ignored' },
      defaultHandler,
    );
    expect(defaultHandler).not.toHaveBeenCalled();

    // MODULE_LEVEL_DIRECTIVE warnings for other directives should pass through
    const otherDirectiveWarning = {
      code: "MODULE_LEVEL_DIRECTIVE",
      message: '"use strict" was ignored',
    };
    bundlerOptions.onwarn(otherDirectiveWarning, defaultHandler);
    expect(defaultHandler).toHaveBeenCalledWith(otherDirectiveWarning);

    // Other warning codes should pass through to the default handler
    defaultHandler.mockClear();
    const otherWarning = { code: "CIRCULAR_DEPENDENCY", message: "circular" };
    bundlerOptions.onwarn(otherWarning, defaultHandler);
    expect(defaultHandler).toHaveBeenCalledWith(otherWarning);
  });

  it("suppresses IMPORT_IS_UNDEFINED noise for generated proxy/middleware fallback probes", async () => {
    const plugins = vinext() as any[];
    const configPlugin = plugins.find((p) => p.name === "vinext:config");
    expect(configPlugin).toBeDefined();

    const result = await configPlugin.config(
      { root: FIXTURE_DIR, plugins: [] },
      { command: "build", mode: "production" },
    );

    expect(result.build).toBeDefined();
    const bundlerOptions = getBuildBundlerOptions(result);
    expect(bundlerOptions).toBeDefined();
    expect(bundlerOptions.onwarn).toBeDefined();

    const defaultHandler = vi.fn();

    bundlerOptions.onwarn(
      {
        code: "IMPORT_IS_UNDEFINED",
        message:
          "[IMPORT_IS_UNDEFINED] Warning: Import `default` will always be undefined because there is no matching export in 'proxy.ts'\\n      ╭─[ \\0virtual:vinext-rsc-entry:2632:34 ]",
      },
      defaultHandler,
    );
    expect(defaultHandler).not.toHaveBeenCalled();

    bundlerOptions.onwarn(
      {
        code: "IMPORT_IS_UNDEFINED",
        message:
          "[IMPORT_IS_UNDEFINED] Warning: Import `default` will always be undefined because there is no matching export in 'middleware.ts'\\n      ╭─[ \\0virtual:vinext-server-entry:168:34 ]",
      },
      defaultHandler,
    );
    expect(defaultHandler).not.toHaveBeenCalled();

    bundlerOptions.onwarn(
      {
        code: "IMPORT_IS_UNDEFINED",
        message:
          "[IMPORT_IS_UNDEFINED] Warning: Import `proxy` will always be undefined because there is no matching export in 'proxy.tsx'\\n      ╭─[ \\0virtual:vinext-rsc-entry:2632:34 ]",
      },
      defaultHandler,
    );
    expect(defaultHandler).not.toHaveBeenCalled();

    bundlerOptions.onwarn(
      {
        code: "IMPORT_IS_UNDEFINED",
        message:
          "[IMPORT_IS_UNDEFINED] Warning: Import `middleware` will always be undefined because there is no matching export in 'middleware.jsx'\\n      ╭─[ \\0virtual:vinext-server-entry:168:34 ]",
      },
      defaultHandler,
    );
    expect(defaultHandler).not.toHaveBeenCalled();

    bundlerOptions.onwarn(
      {
        code: "IMPORT_IS_UNDEFINED",
        message:
          "[IMPORT_IS_UNDEFINED] Warning: Import `default` will always be undefined because there is no matching export in 'some-user-file.ts'",
      },
      defaultHandler,
    );
    expect(defaultHandler).toHaveBeenCalledTimes(1);

    bundlerOptions.onwarn(
      {
        code: "IMPORT_IS_UNDEFINED",
        message:
          "[IMPORT_IS_UNDEFINED] Warning: Import `proxy` will always be undefined because there is no matching export in 'some-user-file.ts'",
      },
      defaultHandler,
    );
    expect(defaultHandler).toHaveBeenCalledTimes(2);
  });

  it("preserves user-supplied build.rolldownOptions.onwarn", async () => {
    const plugins = vinext() as any[];
    const configPlugin = plugins.find((p) => p.name === "vinext:config");
    expect(configPlugin).toBeDefined();

    const userOnwarn = vi.fn();
    const result = await configPlugin.config(
      {
        root: FIXTURE_DIR,
        plugins: [],
        build: { rolldownOptions: { onwarn: userOnwarn } },
      },
      { command: "build", mode: "production" },
    );

    const bundlerOptions = getBuildBundlerOptions(result);
    const defaultHandler = vi.fn();

    // "use client" should still be suppressed (user handler NOT called)
    bundlerOptions.onwarn(
      { code: "MODULE_LEVEL_DIRECTIVE", message: '"use client" was ignored' },
      defaultHandler,
    );
    expect(userOnwarn).not.toHaveBeenCalled();
    expect(defaultHandler).not.toHaveBeenCalled();

    // Other warnings should be forwarded to the user's handler
    const otherWarning = { code: "CIRCULAR_DEPENDENCY", message: "circular" };
    bundlerOptions.onwarn(otherWarning, defaultHandler);
    expect(userOnwarn).toHaveBeenCalledWith(otherWarning, defaultHandler);
    expect(defaultHandler).not.toHaveBeenCalled();
  });

  it("registers vinext:mdx proxy plugin with enforce pre for correct ordering", async () => {
    const plugins = vinext() as any[];
    const mdxProxy = plugins.find((p) => p.name === "vinext:mdx");
    const mdxConfigProxy = plugins.find((p) => p.name === "vinext:mdx-config");
    expect(mdxProxy).toBeDefined();
    expect(mdxConfigProxy).toBeDefined();
    expect(mdxProxy.enforce).toBe("pre");
    expect(mdxConfigProxy.enforce).toBe("pre");
    // The transform proxy runs before React so compiled MDX receives Fast Refresh.
    // The config proxy remains after vinext:config, which creates the delegate.
    expect(mdxProxy.config).toBeUndefined();
    expect(typeof mdxConfigProxy.config).toBe("function");
    // transform is an object-form hook: a native id filter gates the JS handler
    // so it only runs for .mdx files instead of every module in the graph.
    expect(typeof mdxProxy.transform).toBe("object");
    expect(typeof mdxProxy.transform.handler).toBe("function");
    const { include, exclude } = mdxProxy.transform.filter.id;
    expect(include.test("/app/page.mdx") && !exclude.test("/app/page.mdx")).toBe(true);
    expect(include.test("./foo.ts")).toBe(false);
    // Config proxy is inert when no MDX files are detected (mdxDelegate is null)
    expect(mdxConfigProxy.config({}, { command: "build", mode: "production" })).toBeUndefined();
  });

  it("vinext:mdx filter skips ids that contain a query string (regression: ?raw)", () => {
    // @mdx-js/rollup strips the query before matching the file extension, so it
    // would compile "foo.mdx?raw" as MDX and return compiled JSX instead of raw
    // text. The id filter must exclude any id with a "?" so the handler never
    // runs for query imports.
    const plugins = vinext() as any[];
    const mdxProxy = plugins.find((p: any) => p.name === "vinext:mdx");
    const { include, exclude } = mdxProxy.transform.filter.id;
    const matches = (id: string) => include.test(id) && !exclude.test(id);

    // Common query-param import patterns that must be skipped
    expect(matches("/app/content.mdx?raw")).toBe(false);
    expect(matches("/app/page.mdx?url")).toBe(false);
    expect(matches("/app/page.mdx?inline")).toBe(false);
    expect(matches("/app/page.mdx?v=123")).toBe(false);
    expect(matches("/app/page.mdx?mdx")).toBe(false);
    // Edge case: query value contains .mdx but isn't the extension
    expect(matches("/app/page.mdx?something.mdx")).toBe(false);
    // Plain .mdx still matches the filter
    expect(matches("/app/page.mdx")).toBe(true);
  });

  it("vinext:mdx lazily compiles plain .mdx imports that were not pre-detected", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-mdx-lazy-"));

    try {
      await fsp.writeFile(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "vinext-mdx-lazy", private: true, type: "module" }),
      );

      const plugins = vinext({ appDir: tmpDir }) as any[];
      const configPlugin = plugins.find((p) => p.name === "vinext:config");
      const mdxProxy = plugins.find((p) => p.name === "vinext:mdx");

      await configPlugin.config(
        { root: tmpDir, plugins: [] },
        { command: "build", mode: "production" },
      );

      const result = await mdxProxy.transform.handler.call(
        mdxProxy,
        `---
title: "Second Post"
---

export const marker = "mdx-evaluated";

# Hello <span>world</span>
`,
        path.join(tmpDir, "content", "post.mdx"),
        {},
      );

      expect(result).toBeDefined();
      expect(result.code).toContain("mdx-evaluated");
      expect(result.code).not.toContain('title: "Second Post"');
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("vinext:mdx proxy logic — ?raw guard prevents delegate from compiling query imports", () => {
    // Self-contained unit test that exercises the guard independently of whether
    // mdxDelegate is set. Without the guard, @mdx-js/rollup silently compiles
    // ?raw imports into JSX; with it, the proxy returns undefined (pass-through).
    const mockTransformResult = { code: "/* compiled mdx */", map: null };
    const mockDelegate = {
      transform: vi.fn().mockReturnValue(mockTransformResult),
    };

    // Proxy WITHOUT the query guard — reproduces the bug
    function transformWithoutGuard(code: string, id: string) {
      if (!mockDelegate.transform) return;
      return (mockDelegate.transform as any).call({}, code, id, {});
    }

    // Proxy WITH the query guard — the fix
    function transformWithGuard(code: string, id: string) {
      // Skip ?raw and other query imports — @mdx-js/rollup ignores the query
      // and would compile the file as MDX instead of returning raw text.
      if (id.includes("?")) return;
      if (!mockDelegate.transform) return;
      return (mockDelegate.transform as any).call({}, code, id, {});
    }

    // Without the guard: ?raw import is incorrectly handed to the MDX compiler
    expect(transformWithoutGuard("", "/app/content.mdx?raw")).toEqual(mockTransformResult);
    expect(mockDelegate.transform).toHaveBeenCalledWith("", "/app/content.mdx?raw", {});

    mockDelegate.transform.mockClear();

    // With the guard: ?raw import is skipped (undefined = Vite pass-through)
    expect(transformWithGuard("", "/app/content.mdx?raw")).toBeUndefined();
    expect(mockDelegate.transform).not.toHaveBeenCalled();

    // Plain .mdx (no query) still goes through the delegate
    expect(transformWithGuard("", "/app/content.mdx")).toEqual(mockTransformResult);
    expect(mockDelegate.transform).toHaveBeenCalledWith("", "/app/content.mdx", {});
  });
});

describe("Production build", () => {
  let sharedOutDir: Promise<string> | undefined;

  // Build the server and client bundles of the fixture from the current source,
  // into a fresh directory, the first time a test asks for them. Only the tests
  // that read the shared bundles call this, so each can run on its own (`-t`)
  // and none picks up a bundle from an earlier run, while the tests that build
  // their own app don't pay for (or fail on) this build.
  function getSharedOutDir(): Promise<string> {
    sharedOutDir ??= buildPagesFixtureToFreshOutDir(FIXTURE_DIR, "vinext-pages-prod-build-");
    return sharedOutDir;
  }

  afterAll(async () => {
    const outDir = await sharedOutDir?.catch(() => undefined);
    if (outDir) {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("produces SSR server entry via vite build --ssr", async () => {
    const outDir = await getSharedOutDir();
    // Verify the server entry was produced
    const entryPath = path.join(outDir, "server", "entry.js");
    expect(fs.existsSync(entryPath)).toBe(true);

    const entryContent = fs.readFileSync(entryPath, "utf-8");
    // Should export renderPage and handleApiRoute
    expect(entryContent).toContain("renderPage");
    expect(entryContent).toContain("handleApiRoute");
    // Should contain route patterns from our fixture pages
    expect(entryContent).toContain("/about");
    expect(entryContent).toContain("/ssr");
    // pages/declaration-file.d.ts is not a page (Next.js 404-page e2e test).
    expect(entryContent).not.toContain("declaration-file");
  });

  // Ported from Next.js: test/e2e/handle-non-hoisted-swc-helpers/index.test.ts
  // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/handle-non-hoisted-swc-helpers/index.test.ts
  it("resolves framework-owned SWC helpers when they are not hoisted", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-swc-helpers-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const fixtureNodeModules = path.join(tmpRoot, "node_modules");
    const fixtureOutDir = path.join(tmpRoot, "dist");

    try {
      await fsp.mkdir(fixtureNodeModules, { recursive: true });
      for (const packageName of ["next", "react", "react-dom"]) {
        await fsp.symlink(
          path.join(rootNodeModules, packageName),
          path.join(fixtureNodeModules, packageName),
          "junction",
        );
      }
      const appRootHelpers = path.join(fixtureNodeModules, "@swc", "helpers");
      await fsp.mkdir(path.join(appRootHelpers, "_"), { recursive: true });
      await fsp.writeFile(
        path.join(appRootHelpers, "package.json"),
        JSON.stringify({ name: "@swc/helpers", version: "0.0.0-app-root" }),
      );
      await fsp.writeFile(path.join(appRootHelpers, "_", "_object_spread.js"), "const = ;\n");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "index.jsx"),
        `export default function Page() {
  return <p>hello world</p>;
}

export function getServerSideProps() {
  const helper = require("@swc/helpers/_/_object_spread");
  console.log(helper);
  return { props: { now: Date.now() } };
}
`,
      );

      await buildPagesFixtureToOutDir(tmpRoot, fixtureOutDir);

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const prodServer = unwrapStartedProdServer(
        await startProdServer({
          port: 0,
          host: "127.0.0.1",
          outDir: fixtureOutDir,
          noCompression: true,
        }),
      );

      try {
        const address = prodServer.address() as { port: number };
        const response = await fetch(`http://127.0.0.1:${address.port}/`);
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("hello world");
      } finally {
        await new Promise<void>((resolve) => prodServer.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("runMiddleware in generated pages prod entry executes named proxy export", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-proxy-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const fixtureOutDir = path.join(tmpRoot, "dist");

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });

      await fsp.writeFile(
        path.join(tmpRoot, "pages", "index.tsx"),
        "export default function Page() { return <div>ok</div>; }\n",
      );

      await fsp.writeFile(
        path.join(tmpRoot, "proxy.js"),
        `import { NextResponse } from "next/server";
export function proxy(request) {
  const url = new URL(request.url);
  if (url.pathname === "/protected") {
    return NextResponse.redirect(new URL("/login", request.url));
  }
  return NextResponse.next();
}
export const config = { matcher: ["/protected"] };
`,
      );

      await build({
        root: tmpRoot,
        configFile: false,
        plugins: [vinext()],
        logLevel: "silent",
        build: {
          outDir: path.join(fixtureOutDir, "server"),
          ssr: "virtual:vinext-server-entry",
          rolldownOptions: {
            output: {
              entryFileNames: "entry.js",
            },
          },
        },
      });

      const entryPath = path.join(fixtureOutDir, "server", "entry.js");
      const entryModule = await import(pathToFileURL(entryPath).href);
      const result = await entryModule.runMiddleware(new Request("http://localhost/protected"));

      expect(result.continue).toBe(false);
      expect(result.redirectStatus).toBe(307);
      expect(result.redirectUrl).toContain("/login");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("runMiddleware in generated pages prod entry prefers named proxy export over default (matching Next.js)", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-proxy-precedence-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const fixtureOutDir = path.join(tmpRoot, "dist");

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });

      await fsp.writeFile(
        path.join(tmpRoot, "pages", "index.tsx"),
        "export default function Page() { return <div>ok</div>; }\n",
      );

      await fsp.writeFile(
        path.join(tmpRoot, "proxy.js"),
        `import { NextResponse } from "next/server";
export default function defaultProxy(request) {
  const url = new URL(request.url);
  if (url.pathname === "/protected") {
    return NextResponse.redirect(new URL("/from-default", request.url));
  }
  return NextResponse.next();
}
export function proxy(request) {
  const url = new URL(request.url);
  if (url.pathname === "/protected") {
    return NextResponse.redirect(new URL("/from-proxy", request.url));
  }
  return NextResponse.next();
}
export function middleware(request) {
  const url = new URL(request.url);
  if (url.pathname === "/protected") {
    return NextResponse.redirect(new URL("/from-middleware", request.url));
  }
  return NextResponse.next();
}
export const config = { matcher: ["/protected"] };
`,
      );

      await build({
        root: tmpRoot,
        configFile: false,
        plugins: [vinext()],
        logLevel: "silent",
        build: {
          outDir: path.join(fixtureOutDir, "server"),
          ssr: "virtual:vinext-server-entry",
          rolldownOptions: {
            output: {
              entryFileNames: "entry.js",
            },
          },
        },
      });

      const entryPath = path.join(fixtureOutDir, "server", "entry.js");
      const entryModule = await import(pathToFileURL(entryPath).href);
      const result = await entryModule.runMiddleware(new Request("http://localhost/protected"));

      expect(result.continue).toBe(false);
      expect(result.redirectStatus).toBe(307);
      expect(result.redirectUrl).toContain("/from-proxy");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("fails the Pages production build when proxy.ts has an invalid export", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-proxy-invalid-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const fixtureOutDir = path.join(tmpRoot, "dist");

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "index.tsx"),
        "export default function Page() { return <div>ok</div>; }\n",
      );
      await fsp.writeFile(path.join(tmpRoot, "proxy.ts"), "export function middleware() {}\n");

      await expect(
        build({
          root: tmpRoot,
          configFile: false,
          plugins: [vinext()],
          logLevel: "silent",
          build: {
            outDir: path.join(fixtureOutDir, "server"),
            ssr: "virtual:vinext-server-entry",
            rolldownOptions: {
              output: { entryFileNames: "entry.js" },
            },
          },
        }),
      ).rejects.toThrow(
        "./proxy.ts\nError: Proxy is missing expected function export name\nThis function is what Next.js runs for every request handled by this proxy (previously called middleware).",
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("produces client bundle with page chunks and SSR manifest", async () => {
    const outDir = await getSharedOutDir();
    // Verify client JS output exists under Next.js's canonical
    // `_next/static/chunks/` directory.
    const assetsDir = path.join(outDir, "client", "_next", "static", "chunks");
    expect(fs.existsSync(assetsDir)).toBe(true);

    // Verify SSR manifest was produced
    const manifestPath = path.join(outDir, "client", ".vite", "ssr-manifest.json");
    expect(fs.existsSync(manifestPath)).toBe(true);

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as Record<string, string[]>;
    // Manifest should have entries (module IDs -> asset URLs)
    expect(Object.keys(manifest).length).toBeGreaterThan(0);

    // Verify build manifest was also produced (needed for lazy chunk computation)
    const buildManifestPath = path.join(outDir, "client", ".vite", "manifest.json");
    expect(fs.existsSync(buildManifestPath)).toBe(true);
    const buildManifest = JSON.parse(fs.readFileSync(buildManifestPath, "utf-8")) as Record<
      string,
      ClientBuildManifestEntry
    >;
    const counterBuildManifestEntries = findBuildManifestEntries(
      buildManifest,
      "pages/counter.tsx",
    );
    expect(counterBuildManifestEntries.length).toBeGreaterThan(0);
    expect(counterBuildManifestEntries.some(([, entry]) => typeof entry.file === "string")).toBe(
      true,
    );

    // There should be JS files in the assets directory
    const assets = fs.readdirSync(assetsDir);
    const jsFiles = assets.filter((f: string) => f.endsWith(".js"));
    expect(jsFiles.length).toBeGreaterThan(0);

    // Client bundle should be code-split: framework (React/ReactDOM) in its
    // own chunk, vinext runtime in another, and the entry bootstrap should be
    // small (not a monolithic bundle containing all vendor code). Chunk names
    // live in the build manifest; emitted file names are hash-only.
    const chunkFileByName = (name: string) => {
      const file = Object.values(buildManifest).find((entry) => entry.name === name)?.file;
      return file ? path.basename(file) : undefined;
    };
    const frameworkChunk = chunkFileByName("framework");
    const vinextChunk = chunkFileByName("vinext");
    const entryChunk = Object.values(buildManifest).find((entry) => entry.isEntry)?.file;
    expect(frameworkChunk).toBeDefined();
    expect(vinextChunk).toBeDefined();
    expect(entryChunk).toBeDefined();
    for (const file of [frameworkChunk, vinextChunk, entryChunk]) {
      expect(jsFiles).toContain(path.basename(file!));
      expect(path.basename(file!)).toMatch(/^[\w-]{8}\.js$/);
    }

    // The entry chunk should stay small: it contains the hydration bootstrap
    // and this fixture's generated route table, but not the React framework.
    // Before code-splitting this was ~200KB+. This shared fixture grows with
    // parity routes, so allow their generated route-table entries while
    // retaining a tight guard against framework code entering the bootstrap.
    if (entryChunk) {
      const entrySize = fs.statSync(path.join(assetsDir, path.basename(entryChunk))).size;
      expect(entrySize).toBeLessThan(36 * 1024); // < 36 KB, including storage-policy, encoded-path, config query-param, res.revalidate and getStaticPaths request-time fixture routes
    }

    const counterManifestEntry = Object.entries(manifest).find(
      ([key]) => key.endsWith("/pages/counter.tsx") || key === "pages/counter.tsx",
    );
    expect(counterManifestEntry).toBeDefined();
    expect(counterManifestEntry?.[1].some((file: string) => file.endsWith(".js"))).toBe(true);

    // A class field named like a getServerSideProps-only helper must not keep
    // that helper's server-only import in the browser graph.
    const clientCode = jsFiles
      .map((file) => fs.readFileSync(path.join(assetsDir, file), "utf-8"))
      .join("\n");
    expect(clientCode).toContain("class-field-posts");
    expect(clientCode).not.toContain("class-field-gssp-server-only.internal");
  });

  it("preserves basePath on backfilled SSR manifest entries and emitted asset tags", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-basepath-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const fixtureOutDir = path.join(tmpRoot, "dist");

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });

      await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
      await fsp.writeFile(
        path.join(tmpRoot, "next.config.mjs"),
        `export default { basePath: "/docs" };\n`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "counter.tsx"),
        `import { useState } from "react";
export default function CounterPage() {
  const [count, setCount] = useState(0);
  return (
    <button data-testid="increment" onClick={() => setCount((c) => c + 1)}>
      Count: {count}
    </button>
  );
}
`,
      );

      await build({
        root: tmpRoot,
        configFile: false,
        plugins: [vinext()],
        logLevel: "silent",
        build: {
          outDir: path.join(fixtureOutDir, "server"),
          ssr: "virtual:vinext-server-entry",
          rolldownOptions: { output: { entryFileNames: "entry.js" } },
        },
      });

      await build({
        root: tmpRoot,
        configFile: false,
        plugins: [vinext()],
        logLevel: "silent",
        build: {
          outDir: path.join(fixtureOutDir, "client"),
          manifest: true,
          ssrManifest: true,
          rolldownOptions: { input: "virtual:vinext-client-entry" },
        },
      });

      const buildManifestPath = path.join(fixtureOutDir, "client", ".vite", "manifest.json");
      const buildManifest = JSON.parse(fs.readFileSync(buildManifestPath, "utf-8")) as Record<
        string,
        ClientBuildManifestEntry
      >;
      const counterBuildManifestEntries = findBuildManifestEntries(
        buildManifest,
        "pages/counter.tsx",
      );
      expect(counterBuildManifestEntries.length).toBeGreaterThan(0);
      expect(counterBuildManifestEntries.some(([, entry]) => typeof entry.file === "string")).toBe(
        true,
      );

      const manifestPath = path.join(fixtureOutDir, "client", ".vite", "ssr-manifest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as Record<
        string,
        string[]
      >;
      const counterManifestEntry = Object.entries(manifest).find(
        ([key]) => key.endsWith("/pages/counter.tsx") || key === "pages/counter.tsx",
      );
      expect(counterManifestEntry).toBeDefined();
      // Next.js parity: when `basePath` is set and `assetPrefix` is unset,
      // `assetPrefix` falls back to `basePath`. The on-disk layout therefore
      // mirrors `<basePath>/_next/static/...` rather than the legacy
      // `<basePath>/assets/...` Vite default.
      // See packages/next/src/server/config.ts:528-531.
      //
      // Every entry should be anchored under basePath. With the parity
      // fallback in effect, entries land under `<basePath>/_next/static/`
      // (Vite's raw SSR manifest may produce duplicate-prefixed entries
      // alongside the backfilled ones — both forms start with `docs/` so
      // the prod-server's URL→file lookup is unaffected. The
      // user-visible HTML asserts below are the source of truth).
      expect(counterManifestEntry?.[1].every((file: string) => file.startsWith("docs/"))).toBe(
        true,
      );

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const prodServer = unwrapStartedProdServer(
        await startProdServer({
          port: 0,
          host: "127.0.0.1",
          outDir: fixtureOutDir,
        }),
      );

      try {
        const addr = prodServer.address() as { port: number };
        const baseUrl = `http://127.0.0.1:${addr.port}`;
        const res = await fetch(`${baseUrl}/docs/counter`);
        expect(res.status).toBe(200);
        const html = await res.text();
        // Asset URLs land under `<basePath>/_next/static/` per Next.js
        // parity (basePath→assetPrefix fallback). Stylesheets and scripts
        // both share the same prefix.
        expect(html).toContain('href="/docs/_next/static/');
        expect(html).toContain('src="/docs/_next/static/');

        // Every emitted asset URL must actually resolve to 200 from the
        // prod server. The previous version of this test only asserted
        // the URLs APPEAR in HTML, not that they were served correctly.
        // The Pages Router asset lookup was stripping basePath BEFORE
        // matching against the assetPrefix, so requests for
        // `/docs/_next/static/...` were 404ing when assetPrefix fell
        // back to basePath (round-5 review feedback on #1311).
        const assetUrls = new Set<string>();
        for (const m of html.matchAll(
          /<(?:script|link)[^>]+(?:src|href)="(\/docs\/_next\/[^"]+)"/g,
        )) {
          assetUrls.add(m[1]);
        }
        expect(assetUrls.size).toBeGreaterThan(0);
        for (const url of assetUrls) {
          const assetRes = await fetch(`${baseUrl}${url}`);
          expect(assetRes.status, `expected 200 for ${url}`).toBe(200);
        }
      } finally {
        await new Promise<void>((resolve) => prodServer.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("emits Pages asset tags under a distinct assetPrefix (not basePath) and serves them 200", async () => {
    // Regression guard for the basePath + distinct path-style assetPrefix bug:
    // collectAssetTags used to emit modulepreload/script hrefs as
    // /<basePath>/<assetPrefix>/_next/... (404) because the SSR-manifest values
    // are base-anchored. assetPrefix REPLACES basePath for asset URLs, so the
    // emitted hrefs must be /<assetPrefix>/_next/... — which is what actually
    // serves. This test fetches every emitted asset URL and asserts 200.
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-baseprefix-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const fixtureOutDir = path.join(tmpRoot, "dist");

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });
      await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
      await fsp.writeFile(
        path.join(tmpRoot, "next.config.mjs"),
        `export default { basePath: "/docs", assetPrefix: "/cdn" };\n`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "counter.tsx"),
        `import { useState } from "react";
export default function CounterPage() {
  const [count, setCount] = useState(0);
  return (
    <button data-testid="increment" onClick={() => setCount((c) => c + 1)}>
      Count: {count}
    </button>
  );
}
`,
      );

      await build({
        root: tmpRoot,
        configFile: false,
        plugins: [vinext()],
        logLevel: "silent",
        build: {
          outDir: path.join(fixtureOutDir, "server"),
          ssr: "virtual:vinext-server-entry",
          rolldownOptions: { output: { entryFileNames: "entry.js" } },
        },
      });
      await build({
        root: tmpRoot,
        configFile: false,
        plugins: [vinext()],
        logLevel: "silent",
        build: {
          outDir: path.join(fixtureOutDir, "client"),
          manifest: true,
          ssrManifest: true,
          rolldownOptions: { input: "virtual:vinext-client-entry" },
        },
      });

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const prodServer = unwrapStartedProdServer(
        await startProdServer({ port: 0, host: "127.0.0.1", outDir: fixtureOutDir }),
      );

      try {
        const addr = prodServer.address() as { port: number };
        const baseUrl = `http://127.0.0.1:${addr.port}`;
        // Route is under basePath; assets are under assetPrefix.
        const res = await fetch(`${baseUrl}/docs/counter`);
        expect(res.status).toBe(200);
        const html = await res.text();

        // Asset hrefs are anchored under the assetPrefix, NOT basePath, and NOT
        // the buggy base+prefix combination.
        expect(html).toContain('src="/cdn/_next/static/');
        expect(html).not.toContain("/docs/cdn/");
        expect(html).not.toContain('src="/docs/_next/static/');

        // The definitive guard: every emitted asset URL must serve 200.
        const assetUrls = new Set<string>();
        for (const m of html.matchAll(
          /<(?:script|link)[^>]+(?:src|href)="(\/cdn\/_next\/[^"]+)"/g,
        )) {
          assetUrls.add(m[1]);
        }
        expect(assetUrls.size).toBeGreaterThan(0);
        for (const url of assetUrls) {
          const assetRes = await fetch(`${baseUrl}${url}`);
          expect(assetRes.status, `expected 200 for ${url}`).toBe(200);
        }
      } finally {
        await new Promise<void>((resolve) => prodServer.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("renders pages/404 for basePath route misses after stripping one basePath segment", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-basepath-404-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const fixtureOutDir = path.join(tmpRoot, "dist");

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });
      await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
      await fsp.writeFile(
        path.join(tmpRoot, "next.config.mjs"),
        `export default { basePath: "/docs" };\n`,
      );
      await fsp.writeFile(path.join(tmpRoot, "pages", "_app.tsx"), PAGES_APP_COMPONENT);
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "404.tsx"),
        `export default function Custom404() {
  return <main id="custom-404">This page could not be found</main>;
}
`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "hello.tsx"),
        `export default function Hello() {
  return <main id="hello">Hello World</main>;
}
`,
      );

      await buildPagesFixtureToOutDir(tmpRoot, fixtureOutDir);

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const prodServer = unwrapStartedProdServer(
        await startProdServer({
          port: 0,
          host: "127.0.0.1",
          outDir: fixtureOutDir,
        }),
      );

      try {
        const addr = prodServer.address() as { port: number };
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        const res = await fetch(`${baseUrl}/docs/docs/other-page`);
        expect(res.status).toBe(404);
        const html = await res.text();
        expect(html).toContain('id="custom-404"');
        expect(html).toContain("This page could not be found");
        expect(html).toContain('"page":"/404"');
      } finally {
        await new Promise<void>((resolve) => prodServer.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("applies fallback rewrites before rendering custom 404 pages", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-fallback-before-404-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const fixtureOutDir = path.join(tmpRoot, "dist");

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });
      await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
      await fsp.writeFile(
        path.join(tmpRoot, "next.config.mjs"),
        `export default {
  basePath: "/docs",
  async rewrites() {
    return {
      fallback: [{ source: "/:path*", destination: "/fallback" }],
    };
  },
};
`,
      );
      await fsp.writeFile(path.join(tmpRoot, "pages", "_app.tsx"), PAGES_APP_COMPONENT);
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "404.tsx"),
        `export default function Custom404() {
  const shouldThrow = Boolean(
    (globalThis as { __VINEXT_FALLBACK_REWRITE_TEST_RUNTIME?: boolean })
      .__VINEXT_FALLBACK_REWRITE_TEST_RUNTIME,
  );
  if (shouldThrow) {
    throw new Error("pages/404 should not execute before fallback rewrites");
  }
  return <main id="custom-404">This page could not be found</main>;
}
`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "fallback.tsx"),
        `export default function Fallback() {
  return <main id="fallback">Fallback rewrite</main>;
}
`,
      );

      await buildPagesFixtureToOutDir(tmpRoot, fixtureOutDir);

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const prodServer = unwrapStartedProdServer(
        await startProdServer({
          port: 0,
          host: "127.0.0.1",
          outDir: fixtureOutDir,
        }),
      );

      try {
        const addr = prodServer.address() as { port: number };
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        const explicitNotFoundRes = await fetch(`${baseUrl}/docs/404`);
        expect(explicitNotFoundRes.status).toBe(404);
        const explicitNotFoundHtml = await explicitNotFoundRes.text();
        expect(explicitNotFoundHtml).toContain('id="custom-404"');
        expect(explicitNotFoundHtml).toContain("This page could not be found");
        expect(explicitNotFoundHtml).toContain('"page":"/404"');
        expect(explicitNotFoundHtml).not.toContain('id="fallback"');

        (
          globalThis as { __VINEXT_FALLBACK_REWRITE_TEST_RUNTIME?: boolean }
        ).__VINEXT_FALLBACK_REWRITE_TEST_RUNTIME = true;
        const res = await fetch(`${baseUrl}/docs/missing`);
        expect(res.status).toBe(200);
        const html = await res.text();
        expect(html).toContain('id="fallback"');
        expect(html).toContain("Fallback rewrite");
        expect(html).toContain('"page":"/fallback"');
        expect(html).not.toContain("pages/404 should not execute before fallback rewrites");
      } finally {
        delete (globalThis as { __VINEXT_FALLBACK_REWRITE_TEST_RUNTIME?: boolean })
          .__VINEXT_FALLBACK_REWRITE_TEST_RUNTIME;
        await new Promise<void>((resolve) => prodServer.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("falls back to pages/_error for route misses when pages/404 is absent", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-basepath-error-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const fixtureOutDir = path.join(tmpRoot, "dist");

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });
      await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
      await fsp.writeFile(
        path.join(tmpRoot, "next.config.mjs"),
        `export default { basePath: "/docs" };\n`,
      );
      await fsp.writeFile(path.join(tmpRoot, "pages", "_app.tsx"), PAGES_APP_COMPONENT);
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "_error.tsx"),
        `export default function ErrorPage({ statusCode }: { statusCode?: number }) {
  return <main id="custom-error">Error status: {statusCode}</main>;
}
`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "hello.tsx"),
        `export default function Hello() {
  return <main id="hello">Hello World</main>;
}
`,
      );

      await buildPagesFixtureToOutDir(tmpRoot, fixtureOutDir);

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const prodServer = unwrapStartedProdServer(
        await startProdServer({
          port: 0,
          host: "127.0.0.1",
          outDir: fixtureOutDir,
        }),
      );

      try {
        const addr = prodServer.address() as { port: number };
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        const res = await fetch(`${baseUrl}/docs/docs/other-page`);
        expect(res.status).toBe(404);
        const html = await res.text();
        expect(html).toContain('id="custom-error"');
        expect(html).toContain("Error status:");
        expect(html).toContain("404</main>");
        expect(html).toContain('"page":"/_error"');
      } finally {
        await new Promise<void>((resolve) => prodServer.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // Ported from Next.js: test/e2e/error-handler-not-found-req-url/error-handler-not-found-req-url.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/error-handler-not-found-req-url/error-handler-not-found-req-url.test.ts
  it("passes the original request URL and asPath to _error.getInitialProps for getStaticProps notFound", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-gsp-notfound-error-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const fixtureOutDir = path.join(tmpRoot, "dist");

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });
      await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
      await fsp.writeFile(path.join(tmpRoot, "next.config.mjs"), `export default {};\n`);
      await fsp.writeFile(path.join(tmpRoot, "pages", "_app.tsx"), PAGES_APP_COMPONENT);
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "_error.tsx"),
        `import type { NextPageContext } from "next";

type ErrorProps = { reqUrl?: string; asPath?: string };

ErrorPage.getInitialProps = (ctx: NextPageContext): ErrorProps => {
  return {
    reqUrl: ctx.req?.url,
    asPath: ctx.asPath,
  };
};

export default function ErrorPage({ reqUrl, asPath }: ErrorProps) {
  return <p>reqUrl: {reqUrl}, asPath: {asPath}</p>;
}
`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "[slug].tsx"),
        `export default function Page() {
  return <p>hello world</p>;
}

export async function getStaticProps() {
  return {
    notFound: true,
  };
}

export async function getStaticPaths() {
  return {
    paths: [],
    fallback: "blocking",
  };
}
`,
      );

      await buildPagesFixtureToOutDir(tmpRoot, fixtureOutDir);

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const prodServer = unwrapStartedProdServer(
        await startProdServer({
          port: 0,
          host: "127.0.0.1",
          outDir: fixtureOutDir,
        }),
      );

      try {
        const addr = prodServer.address() as { port: number };
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        const res = await fetch(`${baseUrl}/3`);
        expect(res.status).toBe(404);
        const html = await res.text();
        const visibleText = html
          .replace(/<!--[\s\S]*?-->/g, "")
          .replace(/<[^>]*>/g, "")
          .replace(/\s+/g, " ")
          .trim();

        expect(visibleText).toContain("reqUrl: /3, asPath: /3");
        expect(html).toContain('"page":"/_error"');
      } finally {
        await new Promise<void>((resolve) => prodServer.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("renders explicit pages/404 over pages/_error when getStaticProps returns notFound", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-gsp-notfound-404-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const fixtureOutDir = path.join(tmpRoot, "dist");

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });
      await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
      await fsp.writeFile(path.join(tmpRoot, "next.config.mjs"), `export default {};\n`);
      await fsp.writeFile(path.join(tmpRoot, "pages", "_app.tsx"), PAGES_APP_COMPONENT);
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "_error.tsx"),
        `export default function ErrorPage() {
  return <p id="error">_error page</p>;
}
`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "404.tsx"),
        `export default function Custom404() {
  return <p id="custom-404">custom 404</p>;
}
`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "[slug].tsx"),
        `export default function Page() {
  return <p>hello world</p>;
}

export async function getStaticProps() {
  return {
    notFound: true,
  };
}

export async function getStaticPaths() {
  return {
    paths: [],
    fallback: "blocking",
  };
}
`,
      );

      await buildPagesFixtureToOutDir(tmpRoot, fixtureOutDir);

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const prodServer = unwrapStartedProdServer(
        await startProdServer({
          port: 0,
          host: "127.0.0.1",
          outDir: fixtureOutDir,
        }),
      );

      try {
        const addr = prodServer.address() as { port: number };
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        const res = await fetch(`${baseUrl}/3`);
        expect(res.status).toBe(404);
        const html = await res.text();
        expect(html).toContain('id="custom-404"');
        expect(html).toContain("custom 404");
        expect(html).not.toContain('id="error"');
        expect(html).toContain('"page":"/404"');
      } finally {
        await new Promise<void>((resolve) => prodServer.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // Ported from Next.js: test/e2e/not-found-revalidate/not-found-revalidate.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/not-found-revalidate/not-found-revalidate.test.ts
  it("renders an ISR custom 404 when getStaticProps returns notFound", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-gsp-notfound-isr-404-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const fixtureOutDir = path.join(tmpRoot, "dist");

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });
      await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
      await fsp.writeFile(path.join(tmpRoot, "next.config.mjs"), `export default {};\n`);
      await fsp.writeFile(path.join(tmpRoot, "pages", "_app.tsx"), PAGES_APP_COMPONENT);
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "404.tsx"),
        `let renders = 0;

export async function getStaticProps() {
  return { props: { marker: \`404 page \${++renders}\` }, revalidate: 6000 };
}

export default function Custom404({ marker }: { marker: string }) {
  return <p id="not-found">{marker}</p>;
}
`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "[slug].tsx"),
        `export default function Page() {
  return <p>unexpected page</p>;
}

export async function getStaticProps() {
  return { notFound: true, revalidate: 1 };
}

export async function getStaticPaths() {
  return { paths: [], fallback: "blocking" };
}
`,
      );

      await buildPagesFixtureToOutDir(tmpRoot, fixtureOutDir);

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const prodServer = unwrapStartedProdServer(
        await startProdServer({
          port: 0,
          host: "127.0.0.1",
          outDir: fixtureOutDir,
        }),
      );

      try {
        const addr = prodServer.address() as { port: number };
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        const requests = [
          { pathname: "/first", cacheState: "MISS" },
          { pathname: "/first", cacheState: "HIT" },
          { pathname: "/second", cacheState: "MISS" },
        ];
        for (const { pathname, cacheState } of requests) {
          const res = await fetch(`${baseUrl}${pathname}`);
          expect(res.status).toBe(404);
          expect(res.headers.get("cache-control")).toBe(
            "s-maxage=1, stale-while-revalidate=31535999",
          );
          expect(res.headers.get("x-nextjs-cache")).toBe(cacheState);
          expect(res.headers.get("x-vinext-cache")).toBe(cacheState);
          const html = await res.text();
          expect(html).toContain('<p id="not-found">404 page 1</p>');
          expect(html).toContain('"page":"/404"');
        }
      } finally {
        await new Promise<void>((resolve) => prodServer.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // Next.js renders the 404 on the getServerSideProps res, so the 404 keeps the
  // middleware Cache-Control, the handler's own one over it, or a later write
  // from the 404 render's `_app`. A raw `[]` skips the default and emits no
  // header, as Node does.
  it.each([
    {
      kind: "ISR",
      page: `export async function getStaticProps() {
  return { props: {}, revalidate: 60 };
}`,
    },
    { kind: "dynamic", page: "" },
  ])(
    "keeps the getServerSideProps res Cache-Control on a notFound rendered by a $kind 404",
    async ({ kind, page }) => {
      const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-gssp-notfound-404-"));
      const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
      const fixtureOutDir = path.join(tmpRoot, "dist");

      try {
        await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
        await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });
        await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
        await fsp.writeFile(
          path.join(tmpRoot, "next.config.mjs"),
          `export default { generateBuildId: () => "cc-build" };\n`,
        );
        await fsp.writeFile(
          path.join(tmpRoot, "middleware.ts"),
          `import { NextResponse } from "next/server";

export function middleware(request) {
  if (!request.nextUrl.searchParams.has("mw")) return NextResponse.next();
  return NextResponse.next({ headers: { "cache-control": "public, max-age=60" } });
}
`,
        );
        await fsp.writeFile(
          path.join(tmpRoot, "pages", "_app.tsx"),
          `import App from "next/app";

export default function MyApp({ Component, pageProps }) {
  return <Component {...pageProps} />;
}

MyApp.getInitialProps = async (appContext) => {
  const { req, res } = appContext.ctx;
  if (res && String(req?.url ?? "").includes("app-cache-control")) {
    res.setHeader("Cache-Control", "public, max-age=7");
  }
  return App.getInitialProps(appContext);
};
`,
        );
        await fsp.writeFile(
          path.join(tmpRoot, "pages", "404.tsx"),
          `${page}

export default function Custom404() {
  return <p id="not-found">custom 404</p>;
}
`,
        );
        await fsp.writeFile(
          path.join(tmpRoot, "pages", "missing.tsx"),
          `export default function Page() {
  return <p>unexpected page</p>;
}

export async function getServerSideProps({ query, res }) {
  if (query.own !== undefined) res.setHeader("Cache-Control", "s-maxage=5");
  if (query.arr !== undefined) res.setHeader("Cache-Control", query.arr === "empty-string" ? [""] : []);
  return { notFound: true };
}
`,
        );

        await buildPagesFixtureToOutDir(tmpRoot, fixtureOutDir);

        const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
        const prodServer = unwrapStartedProdServer(
          await startProdServer({
            port: 0,
            host: "127.0.0.1",
            outDir: fixtureOutDir,
          }),
        );

        try {
          const addr = prodServer.address() as { port: number };
          const baseUrl = `http://127.0.0.1:${addr.port}`;

          const isr = kind === "ISR";
          const requests = [
            // The first request renders /404, so its `_app` write lands last.
            {
              search: "?mw=1&own=1&app-cache-control=1",
              cacheControl: "public, max-age=7",
              cacheState: isr ? "MISS" : null,
            },
            // The rest read the cached ISR /404 entry, which does not rerun `_app`.
            {
              search: "?mw=1&own=1&app-cache-control=1",
              cacheControl: isr ? "s-maxage=5" : "public, max-age=7",
            },
            { search: "?mw=1", cacheControl: "public, max-age=60" },
            { search: "?mw=1&own=1", cacheControl: "s-maxage=5" },
            { search: "?own=1", cacheControl: "s-maxage=5" },
            { search: "", cacheControl: "private, no-cache, no-store, max-age=0, must-revalidate" },
            { search: "?arr=empty", cacheControl: null },
            { search: "?mw=1&arr=empty-string", cacheControl: "" },
          ];
          for (const { search, cacheControl, cacheState = isr ? "HIT" : null } of requests) {
            const res = await fetch(`${baseUrl}/missing${search}`);
            expect(res.status).toBe(404);
            expect(res.headers.get("cache-control")).toBe(cacheControl);
            expect(res.headers.get("x-nextjs-cache")).toBe(cacheState);
            expect(await res.text()).toContain('<p id="not-found">custom 404</p>');
          }

          for (const [search, cacheControl] of [
            ["?arr=empty", null],
            ["?mw=1&arr=empty-string", ""],
          ]) {
            const data = await fetch(`${baseUrl}/_next/data/cc-build/missing.json${search}`);
            expect(data.status).toBe(404);
            expect(data.headers.get("cache-control")).toBe(cacheControl);
          }
        } finally {
          await new Promise<void>((resolve) => prodServer.close(() => resolve()));
        }
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );

  it("passes the original error to _error.getInitialProps when getServerSideProps throws", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-gssp-throw-error-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const fixtureOutDir = path.join(tmpRoot, "dist");

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });
      await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
      await fsp.writeFile(path.join(tmpRoot, "next.config.mjs"), `export default {};\n`);
      await fsp.writeFile(path.join(tmpRoot, "pages", "_app.tsx"), PAGES_APP_COMPONENT);
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "_error.tsx"),
        `import type { NextPageContext } from "next";

type ErrorProps = { errMessage?: string };

ErrorPage.getInitialProps = (ctx: NextPageContext): ErrorProps => {
  return {
    errMessage: ctx.err instanceof Error ? ctx.err.message : String(ctx.err),
  };
};

export default function ErrorPage({ errMessage }: ErrorProps) {
  return <p>errMessage: {errMessage}</p>;
}
`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "index.tsx"),
        `export default function Page() {
  return <p>hello world</p>;
}

export async function getServerSideProps() {
  throw new Error("intentional gssp throw");
}
`,
      );

      await buildPagesFixtureToOutDir(tmpRoot, fixtureOutDir);

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const prodServer = unwrapStartedProdServer(
        await startProdServer({
          port: 0,
          host: "127.0.0.1",
          outDir: fixtureOutDir,
        }),
      );

      try {
        const addr = prodServer.address() as { port: number };
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        const res = await fetch(`${baseUrl}/`);
        expect(res.status).toBe(500);
        const html = await res.text();
        const visibleText = html
          .replace(/<!--[\s\S]*?-->/g, "")
          .replace(/<[^>]*>/g, "")
          .replace(/\s+/g, " ")
          .trim();

        expect(visibleText).toContain("errMessage: intentional gssp throw");
      } finally {
        await new Promise<void>((resolve) => prodServer.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // Ported from Next.js: test/e2e/404-page/404-page.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/404-page/404-page.test.ts
  it("does not publicly cache custom ISR 404 route misses", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-isr-404-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const fixtureOutDir = path.join(tmpRoot, "dist");

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });
      await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
      await fsp.writeFile(path.join(tmpRoot, "next.config.mjs"), `export default {};\n`);
      await fsp.writeFile(path.join(tmpRoot, "pages", "_app.tsx"), PAGES_APP_COMPONENT);
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "404.tsx"),
        `let renders = 0;

export async function getStaticProps() {
  return { props: { marker: \`custom ISR 404 \${++renders}\` }, revalidate: 60 };
}

export default function Custom404({ marker }: { marker: string }) {
  return <main id="custom-404">{marker}</main>;
}
`,
      );

      await buildPagesFixtureToOutDir(tmpRoot, fixtureOutDir);

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const prodServer = unwrapStartedProdServer(
        await startProdServer({
          port: 0,
          host: "127.0.0.1",
          outDir: fixtureOutDir,
        }),
      );

      try {
        const addr = prodServer.address() as { port: number };
        const baseUrl = `http://127.0.0.1:${addr.port}`;
        const missingUrl = `${baseUrl}/cached-custom-404-miss`;

        const first = await fetch(missingUrl);
        expect(first.status).toBe(404);
        expect(first.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
        expect(first.headers.get("x-nextjs-cache")).toBe("MISS");
        expect(first.headers.get("x-vinext-cache")).toBe("MISS");
        const firstHtml = await first.text();
        expect(firstHtml).toContain('id="custom-404"');
        expect(firstHtml).toContain("custom ISR 404 1");

        const second = await fetch(missingUrl);
        expect(second.status).toBe(404);
        expect(second.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
        expect(second.headers.get("x-nextjs-cache")).toBe("HIT");
        expect(second.headers.get("x-vinext-cache")).toBe("HIT");
        const secondHtml = await second.text();
        expect(secondHtml).toContain('id="custom-404"');
        // The response is not publicly cacheable, but Next still reuses the
        // custom /404 page's own internal ISR entry.
        expect(secondHtml).toContain("custom ISR 404 1");
      } finally {
        await new Promise<void>((resolve) => prodServer.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("emits stylesheet and static asset URLs for backfilled inlined pages", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-inline-assets-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const fixtureOutDir = path.join(tmpRoot, "dist");

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });

      await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
      await fsp.writeFile(path.join(tmpRoot, "next.config.mjs"), `export default {};\n`);
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "counter.module.css"),
        `.button { color: red; background-image: url("./dot.svg"); }\n`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "dot.svg"),
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5"/></svg>\n`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "counter.tsx"),
        `import { useState } from "react";
import styles from "./counter.module.css";
export default function CounterPage() {
  const [count, setCount] = useState(0);
  return (
    <button className={styles.button} data-testid="increment" onClick={() => setCount((c) => c + 1)}>
      Count: {count}
    </button>
  );
}
`,
      );

      await build({
        root: tmpRoot,
        configFile: false,
        plugins: [vinext()],
        logLevel: "silent",
        build: {
          outDir: path.join(fixtureOutDir, "server"),
          ssr: "virtual:vinext-server-entry",
          rolldownOptions: { output: { entryFileNames: "entry.js" } },
        },
      });

      await build({
        root: tmpRoot,
        configFile: false,
        plugins: [vinext()],
        logLevel: "silent",
        build: {
          outDir: path.join(fixtureOutDir, "client"),
          manifest: true,
          ssrManifest: true,
          rolldownOptions: { input: "virtual:vinext-client-entry" },
        },
      });

      const buildManifestPath = path.join(fixtureOutDir, "client", ".vite", "manifest.json");
      const buildManifest = JSON.parse(fs.readFileSync(buildManifestPath, "utf-8")) as Record<
        string,
        ClientBuildManifestEntry
      >;
      const counterBuildManifestEntries = findBuildManifestEntries(
        buildManifest,
        "pages/counter.tsx",
      );
      expect(counterBuildManifestEntries.length).toBeGreaterThan(0);
      expect(
        counterBuildManifestEntries.some(
          ([, entry]) =>
            typeof entry.file === "string" ||
            (Array.isArray(entry.css) && entry.css.length > 0) ||
            (Array.isArray(entry.assets) && entry.assets.length > 0),
        ),
      ).toBe(true);

      const manifestPath = path.join(fixtureOutDir, "client", ".vite", "ssr-manifest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as Record<
        string,
        string[]
      >;
      const counterManifestEntries = Object.entries(manifest).filter(
        ([key]) => key.endsWith("/pages/counter.tsx") || key === "pages/counter.tsx",
      );
      expect(counterManifestEntries.length).toBeGreaterThan(0);
      const populatedCounterManifestEntry = counterManifestEntries.find(([, files]) =>
        files.some((file: string) => file.endsWith(".css")),
      );
      expect(populatedCounterManifestEntry).toBeDefined();
      const cssFile = populatedCounterManifestEntry?.[1].find((file: string) =>
        file.endsWith(".css"),
      );
      expect(cssFile).toBeDefined();
      const cssContent = fs.readFileSync(path.join(fixtureOutDir, "client", cssFile!), "utf-8");
      expect(cssContent).toContain("url(");
      expect(cssContent).toMatch(/data:image\/svg\+xml|\.svg/);

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const prodServer = unwrapStartedProdServer(
        await startProdServer({
          port: 0,
          host: "127.0.0.1",
          outDir: fixtureOutDir,
        }),
      );

      try {
        const addr = prodServer.address() as { port: number };
        const res = await fetch(`http://127.0.0.1:${addr.port}/counter`);
        expect(res.status).toBe(200);
        const html = await res.text();
        expect(html).toContain('rel="stylesheet"');
        expect(html).toContain(".css");
      } finally {
        await new Promise<void>((resolve) => prodServer.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("serves pages from production build end-to-end", async () => {
    const outDir = await getSharedOutDir();
    const serverEntryPath = path.join(outDir, "server", "entry.js");
    const manifestPath = path.join(outDir, "client", ".vite", "ssr-manifest.json");

    // Import the server entry
    const serverEntry = await import(pathToFileURL(serverEntryPath).href);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));

    // Create a minimal HTTP server using the built entry.
    // The server entry uses Web-standard Request/Response, so we bridge
    // from Node.js HTTP objects.
    const { createServer: createHttpServer } = await import("node:http");
    const httpServer = createHttpServer((req, res) => {
      void (async () => {
        const url = req.url ?? "/";
        const pathname = url.split("?")[0];

        // Convert Node.js req to Web Request
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (v) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
        }
        const host = req.headers.host ?? "localhost";
        const method = req.method ?? "GET";
        const init: RequestInit & { duplex?: "half" } = {
          method,
          headers,
        };
        if (method !== "GET" && method !== "HEAD") {
          init.body = Readable.toWeb(req) as ReadableStream;
          init.duplex = "half";
        }
        const webRequest = new Request(`http://${host}${url}`, init);

        let response: Response;
        if (pathname.startsWith("/api/") || pathname === "/api") {
          response = await serverEntry.handleApiRoute(webRequest, url);
        } else {
          response = await serverEntry.renderPage(webRequest, url, manifest);
        }

        // Pipe Web Response back to Node.js res
        const body = await response.text();
        const resHeaders: Record<string, string> = {};
        response.headers.forEach((v: string, k: string) => {
          resHeaders[k] = v;
        });
        res.writeHead(response.status, response.statusText || undefined, resHeaders);
        res.end(body);
      })().catch((error: unknown) => {
        res.destroy(error instanceof Error ? error : new Error(String(error)));
      });
    });

    // Start on a random port
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    const addr = httpServer.address() as { port: number };
    const prodUrl = `http://localhost:${addr.port}`;

    try {
      // Test: index page renders
      const indexRes = await fetch(`${prodUrl}/`);
      expect(indexRes.status).toBe(200);
      const indexHtml = await indexRes.text();
      expect(indexHtml).toContain("Hello, vinext!");
      expect(indexHtml).toContain("__NEXT_DATA__");
      // The two-call build registers no client metadata, so hydration scripts
      // must come from the on-disk SSR manifest regardless of file names.
      const clientScriptSrcs = [
        ...indexHtml.matchAll(/<script type="module"[^>]*\bsrc="([^"]+)"/g),
      ].map((match) => match[1]);
      const sharedChunks: string[] = manifest[SSR_MANIFEST_SHARED_CHUNKS_KEY] ?? [];
      expect(sharedChunks.length).toBeGreaterThan(0);
      for (const file of sharedChunks) {
        expect(clientScriptSrcs).toContain("/" + file);
      }
      // Ported from Next.js: test/e2e/next-head/index.test.ts
      // https://github.com/vercel/next.js/blob/canary/test/e2e/next-head/index.test.ts
      const indexHeadContents = indexHtml.match(/<head[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? "";
      expect(indexHeadContents.trimStart()).toMatch(/^<meta charset="utf-8"/);
      expect(indexHeadContents.indexOf('name="viewport"')).toBeGreaterThan(
        indexHeadContents.indexOf('charset="utf-8"'),
      );
      expect(indexHeadContents.indexOf('name="description"')).toBeGreaterThan(
        indexHeadContents.indexOf('name="viewport"'),
      );

      // Test: about page renders
      const aboutRes = await fetch(`${prodUrl}/about`);
      expect(aboutRes.status).toBe(200);
      const aboutHtml = await aboutRes.text();
      expect(aboutHtml).toContain("About");

      const isrFirstRes = await fetch(`${prodUrl}/isr-second-render-state`);
      expect(isrFirstRes.status).toBe(200);
      expect(isrFirstRes.headers.get("x-vinext-cache")).toBe("MISS");
      const isrFirstHtml = await isrFirstRes.text();
      expect(isrFirstHtml).toContain('data-testid="head-before">0<');
      expect(isrFirstHtml).toContain('data-testid="private-cache-before">0<');
      expect(isrFirstHtml).toContain('data-testid="inserted-html-before">0<');
      const firstTimestamp = isrFirstHtml.match(/data-testid="timestamp">(\d+)</)?.[1];
      expect(firstTimestamp).toBeDefined();
      expect(isrFirstHtml).toContain(
        `<title data-next-head="">ISR Second Render State ${firstTimestamp}</title>`,
      );

      const isrSecondRes = await fetch(`${prodUrl}/isr-second-render-state`);
      expect(isrSecondRes.status).toBe(200);
      expect(isrSecondRes.headers.get("x-vinext-cache")).toBe("HIT");
      const isrSecondHtml = await isrSecondRes.text();
      expect(isrSecondHtml).toContain('data-testid="head-before">0<');
      expect(isrSecondHtml).toContain('data-testid="private-cache-before">0<');
      expect(isrSecondHtml).toContain('data-testid="inserted-html-before">0<');

      // Next.js regenerates stale Pages entries with a full render, so
      // metadata derived from getStaticProps must advance with the body rather
      // than remaining in the cached shell. Exercise vinext's natural stale
      // background path here: on-demand revalidation uses a different
      // foreground-render path and would not cover background regeneration.
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      const staleRes = await fetch(`${prodUrl}/isr-second-render-state`);
      expect(staleRes.status).toBe(200);
      expect(staleRes.headers.get("x-vinext-cache")).toBe("STALE");
      expect(await staleRes.text()).toContain(`data-testid="timestamp">${firstTimestamp}<`);

      let regeneratedTimestamp: string | undefined;
      let isrRegeneratedHtml = "";
      for (let attempt = 0; attempt < 40; attempt++) {
        const regeneratedRes = await fetch(`${prodUrl}/isr-second-render-state`);
        isrRegeneratedHtml = await regeneratedRes.text();
        regeneratedTimestamp = isrRegeneratedHtml.match(/data-testid="timestamp">(\d+)</)?.[1];
        if (
          regeneratedRes.headers.get("x-vinext-cache") === "HIT" &&
          regeneratedTimestamp !== firstTimestamp
        ) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(regeneratedTimestamp).toBeDefined();
      expect(regeneratedTimestamp).not.toBe(firstTimestamp);
      expect(isrRegeneratedHtml).toContain(
        `<title data-next-head="">ISR Second Render State ${regeneratedTimestamp}</title>`,
      );

      // Test: SSR page with getServerSideProps
      const ssrRes = await fetch(`${prodUrl}/ssr`);
      expect(ssrRes.status).toBe(200);
      // Regression for #1461: gssp pages get the default Cache-Control header.
      expect(ssrRes.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      const ssrHtml = await ssrRes.text();
      expect(ssrHtml).toContain("Server-Side Rendered");

      const ssrCookiesRes = await fetch(`${prodUrl}/ssr-cookies`, {
        headers: {
          Cookie: "_api_session=trusted; theme=dark",
        },
      });
      expect(ssrCookiesRes.status).toBe(200);
      expect(await ssrCookiesRes.text()).toContain(
        '<pre id="cookies">{&quot;_api_session&quot;:&quot;trusted&quot;,&quot;theme&quot;:&quot;dark&quot;}</pre>',
      );

      // Regression for #1461: user-set Cache-Control via res.setHeader sticks.
      const ssrCcRes = await fetch(`${prodUrl}/ssr-cache-control`);
      expect(ssrCcRes.status).toBe(200);
      expect(ssrCcRes.headers.get("cache-control")).toBe("public, max-age=42");
      await ssrCcRes.text();

      // Regression test for #1354: a page that exports `getServerSideProps`
      // via a separate `export { getServerSideProps }` re-export must build
      // and render in production. Previously, the client bundle transform
      // emitted a stub `export const getServerSideProps = undefined;` that
      // collided with the user's local `const getServerSideProps = ...`
      // binding and broke the Rolldown/OXC parse step.
      const gsspNamedRes = await fetch(`${prodUrl}/gssp-named-export`);
      expect(gsspNamedRes.status).toBe(200);
      const gsspNamedHtml = await gsspNamedRes.text();
      expect(gsspNamedHtml).toContain("gSSP via named export");
      expect(gsspNamedHtml).toContain("Hello from named-export gSSP");

      // Test: API route
      const apiRes = await fetch(`${prodUrl}/api/hello`);
      expect(apiRes.status).toBe(200);
      const apiData = await apiRes.json();
      expect(apiData).toEqual({ message: "Hello from API!" });

      const apiCookiesRes = await fetch(`${prodUrl}/api/cookies`, {
        headers: {
          Cookie: "_api_session=trusted; theme=dark",
        },
      });
      expect(apiCookiesRes.status).toBe(200);
      await expect(apiCookiesRes.json()).resolves.toEqual({
        _api_session: "trusted",
        theme: "dark",
      });

      const invalidJsonRes = await fetch(`${prodUrl}/api/parse`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: `{"message":Invalid"}`,
      });
      expect(invalidJsonRes.status).toBe(400);
      expect(invalidJsonRes.statusText).toBe("Invalid JSON");
      expect(await invalidJsonRes.text()).toBe("Invalid JSON");

      const duplicateFormRes = await fetch(`${prodUrl}/api/parse`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "tag=a&tag=b&tag=c",
      });
      expect(duplicateFormRes.status).toBe(200);
      expect(await duplicateFormRes.json()).toEqual({ tag: ["a", "b", "c"] });

      const emptyJsonRes = await fetch(`${prodUrl}/api/parse`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "",
      });
      expect(emptyJsonRes.status).toBe(200);
      expect(await emptyJsonRes.json()).toEqual({});

      const ldJsonRes = await fetch(`${prodUrl}/api/parse`, {
        method: "POST",
        headers: { "Content-Type": "application/ld+json; charset=utf-8" },
        body: JSON.stringify({ title: "doc" }),
      });
      expect(ldJsonRes.status).toBe(200);
      expect(await ldJsonRes.json()).toEqual({ title: "doc" });

      // Test: Pages Router edge runtime API route. Regression coverage for
      // cloudflare/vinext#1338 — edge runtime API routes were reported as
      // returning 500 against the Next.js deploy suite. Verifies the
      // production server entry correctly dispatches edge handlers.
      const edgeApiRes = await fetch(`${prodUrl}/api/edge-hello?a=b`);
      expect(edgeApiRes.status).toBe(200);
      expect(edgeApiRes.headers.get("content-type")).toContain("application/json");
      expect(await edgeApiRes.json()).toEqual({ hello: "world", query: { a: "b" } });

      // Test: Pages Router edge runtime OG image route. Regression coverage
      // for cloudflare/vinext#1338 — OG routes were reported as returning
      // 404 against the Next.js deploy suite.
      const ogRes = await fetch(`${prodUrl}/api/og`);
      expect(ogRes.status).toBe(200);
      expect(ogRes.headers.get("content-type")).toContain("image/png");
      expect((await ogRes.blob()).size).toBeGreaterThan(0);

      // Test: 404 for unknown route
      const notFoundRes = await fetch(`${prodUrl}/nonexistent`);
      expect(notFoundRes.status).toBe(404);

      // Test: page using top-level await (async module).
      // Ported from Next.js: test/e2e/async-modules/index.test.ts
      // https://github.com/vercel/next.js/blob/canary/test/e2e/async-modules/index.test.ts
      const asyncModRes = await fetch(`${prodUrl}/async-modules-test`);
      expect(asyncModRes.status).toBe(200);
      const asyncModHtml = await asyncModRes.text();
      expect(asyncModHtml).toContain('<div id="app-value">hello</div>');
      expect(asyncModHtml).toContain('<div id="page-value">42</div>');

      // Regression for #1458: when getServerSideProps throws, the production
      // server must render the user's custom pages/500.tsx with status 500
      // instead of returning a plain "Internal Server Error" text response.
      // Mirrors Next.js test/e2e/getserversideprops "should handle throw
      // ENOENT correctly" (.nextjs-ref/test/e2e/getserversideprops/test/index.test.ts:377).
      const gsspThrowRes = await fetch(`${prodUrl}/gssp-throw`);
      expect(gsspThrowRes.status).toBe(500);
      const gsspThrowHtml = await gsspThrowRes.text();
      expect(gsspThrowHtml).toContain("custom pages/500");
      expect(gsspThrowHtml).not.toBe("Internal Server Error");
    } finally {
      httpServer.close();
    }
  });

  it("server entry exports runMiddleware function", async () => {
    const outDir = await getSharedOutDir();
    const serverEntryPath = path.join(outDir, "server", "entry.js");
    const serverEntry = await import(pathToFileURL(serverEntryPath).href);
    expect(typeof serverEntry.runMiddleware).toBe("function");
  });

  it("runMiddleware skips non-matching paths", async () => {
    const outDir = await getSharedOutDir();
    const serverEntryPath = path.join(outDir, "server", "entry.js");
    const serverEntry = await import(pathToFileURL(serverEntryPath).href);
    // The middleware matcher is /((?!api|_next|favicon\.ico).*) so /api should not match
    const request = new Request("http://localhost/api/hello");
    const result = await serverEntry.runMiddleware(request);
    expect(result.continue).toBe(true);
    expect(result.redirectUrl).toBeUndefined();
  });

  it("runMiddleware handles redirect (/old-page -> /about)", async () => {
    const outDir = await getSharedOutDir();
    const serverEntryPath = path.join(outDir, "server", "entry.js");
    const serverEntry = await import(pathToFileURL(serverEntryPath).href);
    const request = new Request("http://localhost/old-page");
    const result = await serverEntry.runMiddleware(request);
    expect(result.continue).toBe(false);
    expect(result.redirectUrl).toContain("/about");
    expect(result.redirectStatus).toBe(307);
  });

  it("runMiddleware preserves responseHeaders on redirect (/redirect-with-cookies)", async () => {
    const outDir = await getSharedOutDir();
    const serverEntryPath = path.join(outDir, "server", "entry.js");
    const serverEntry = await import(pathToFileURL(serverEntryPath).href);
    const request = new Request("http://localhost/redirect-with-cookies");
    const result = await serverEntry.runMiddleware(request);
    expect(result.continue).toBe(false);
    expect(result.redirectUrl).toContain("/about");
    expect(result.redirectStatus).toBe(307);
    // The inline runMiddleware codegen must collect non-internal headers
    // (e.g. Set-Cookie) on redirect responses, just like it does for
    // next() and rewrite() responses.
    expect(result.responseHeaders).toBeDefined();
    const cookies = [...result.responseHeaders.entries()]
      .filter(([k]: [string, string]) => k === "set-cookie")
      .map(([, v]: [string, string]) => v);
    expect(cookies.some((c: string) => c.includes("mw-session=abc123"))).toBe(true);
    expect(cookies.some((c: string) => c.includes("mw-theme=dark"))).toBe(true);
  });

  it("runMiddleware handles rewrite (/rewritten -> /ssr)", async () => {
    const outDir = await getSharedOutDir();
    const serverEntryPath = path.join(outDir, "server", "entry.js");
    const serverEntry = await import(pathToFileURL(serverEntryPath).href);
    const request = new Request("http://localhost/rewritten");
    const result = await serverEntry.runMiddleware(request);
    expect(result.continue).toBe(true);
    expect(result.rewriteUrl).toContain("/ssr");
  });

  it("runMiddleware preserves internal middleware cookie headers on rewrites", async () => {
    const outDir = await getSharedOutDir();
    const serverEntryPath = path.join(outDir, "server", "entry.js");
    const serverEntry = await import(pathToFileURL(serverEntryPath).href);
    const request = new Request("http://localhost/rewrite-with-cookie");
    const result = await serverEntry.runMiddleware(request);

    expect(result.continue).toBe(true);
    expect(result.rewriteUrl).toContain("/ssr");
    expect(result.responseHeaders.get("x-middleware-set-cookie")).toContain(
      "rewrite-cookie=visible",
    );
  });

  // Ported from Next.js: test/e2e/middleware-rewrites/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-rewrites/test/index.test.ts
  it("runMiddleware preserves external middleware rewrite destinations", async () => {
    const outDir = await getSharedOutDir();
    const serverEntryPath = path.join(outDir, "server", "entry.js");
    const serverEntry = await import(pathToFileURL(serverEntryPath).href);
    const request = new Request("http://localhost/external-middleware-rewrite");
    const result = await serverEntry.runMiddleware(request);

    expect(result.continue).toBe(true);
    expect(result.rewriteUrl).toBe("https://api.example.com/from-middleware?ok=1");
  });

  it("runMiddleware handles block (/blocked -> 403)", async () => {
    const outDir = await getSharedOutDir();
    const serverEntryPath = path.join(outDir, "server", "entry.js");
    const serverEntry = await import(pathToFileURL(serverEntryPath).href);
    const request = new Request("http://localhost/blocked");
    const result = await serverEntry.runMiddleware(request);
    expect(result.continue).toBe(false);
    expect(result.response).toBeInstanceOf(Response);
    expect(result.response.status).toBe(403);
  });

  it("runMiddleware strips internal cookie headers from custom responses", async () => {
    const outDir = await getSharedOutDir();
    const serverEntryPath = path.join(outDir, "server", "entry.js");
    const serverEntry = await import(pathToFileURL(serverEntryPath).href);
    const request = new Request("http://localhost/blocked-with-cookie");
    const result = await serverEntry.runMiddleware(request);
    expect(result.continue).toBe(false);
    expect(result.response).toBeInstanceOf(Response);
    expect(result.response.status).toBe(403);
    expect(result.response.headers.get("x-middleware-set-cookie")).toBeNull();
    expect(result.response.headers.get("set-cookie")).toContain("blocked=1");
  });

  it("runMiddleware sets x-custom-middleware header on matched paths", async () => {
    const outDir = await getSharedOutDir();
    const serverEntryPath = path.join(outDir, "server", "entry.js");
    const serverEntry = await import(pathToFileURL(serverEntryPath).href);
    // /about matches the middleware but doesn't redirect/rewrite/block
    const request = new Request("http://localhost/about");
    const result = await serverEntry.runMiddleware(request);
    expect(result.continue).toBe(true);
    expect(result.responseHeaders).toBeDefined();
    expect(result.responseHeaders.get("x-custom-middleware")).toBe("active");
  });

  it("runMiddleware preserves x-middleware-request-* headers from NextResponse.next({ request: { headers } })", async () => {
    const outDir = await getSharedOutDir();
    const serverEntryPath = path.join(outDir, "server", "entry.js");
    const serverEntry = await import(pathToFileURL(serverEntryPath).href);
    // /header-override triggers NextResponse.next({ request: { headers } }) which sets
    // x-middleware-request-x-custom-injected header. The runMiddleware codegen must
    // preserve these so the downstream consumer can unpack them into actual request headers.
    const request = new Request("http://localhost/header-override");
    const result = await serverEntry.runMiddleware(request);
    expect(result.continue).toBe(true);
    expect(result.responseHeaders).toBeDefined();
    // x-middleware-request-* headers must be preserved (the fix)
    expect(result.responseHeaders.get("x-middleware-request-x-custom-injected")).toBe(
      "from-middleware",
    );
    // Other x-middleware-* internal headers must be stripped
    expect(result.responseHeaders.get("x-middleware-next")).toBeNull();
  });

  it("runMiddleware returns 500 when middleware throws", async () => {
    const outDir = await getSharedOutDir();
    const serverEntryPath = path.join(outDir, "server", "entry.js");
    const serverEntry = await import(pathToFileURL(serverEntryPath).href);
    const request = new Request("http://localhost/middleware-throw");
    const result = await serverEntry.runMiddleware(request);
    expect(result.continue).toBe(false);
    expect(result.response).toBeInstanceOf(Response);
    expect(result.response.status).toBe(500);
  });
});

describe("Pages bundled CommonJS dependency in a relocated production build", () => {
  let tmpDir: string;
  let deployOutDir: string;
  let canonicalDeployOutDir: string;
  let prodServer: import("node:http").Server | undefined;
  let prodUrl: string;

  beforeAll(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-cjs-dependency-prod-"));
    const sourceRoot = path.join(tmpDir, "source");
    const buildOutDir = path.join(sourceRoot, "dist");
    deployOutDir = path.join(tmpDir, "deployed-output");
    await fsp.mkdir(path.join(sourceRoot, "pages"), { recursive: true });
    await fsp.symlink(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(sourceRoot, "node_modules"),
      "junction",
    );
    await fsp.writeFile(path.join(sourceRoot, "package.json"), JSON.stringify({ type: "module" }));
    await fsp.writeFile(
      path.join(sourceRoot, "pages", "_app.tsx"),
      `export default function App({ Component, pageProps }) {
  return <Component {...pageProps} />;
}
`,
    );
    await fsp.writeFile(
      path.join(sourceRoot, "pages", "async-module.tsx"),
      `const value = await Promise.resolve(42);
export default function AsyncPage() {
  return <p>{value}</p>;
}
`,
    );
    await fsp.writeFile(
      path.join(sourceRoot, "pages", "cjs-dependency-globals.jsx"),
      `import regeneratorRuntimePath from "next/dist/compiled/regenerator-runtime/path";
export function getServerSideProps() {
  return { props: { runtimePath: regeneratorRuntimePath.path } };
}
export default function Page({ runtimePath }) {
  return <p id="runtime-path">{runtimePath}</p>;
}
`,
    );

    const builder = await createBuilder({
      root: sourceRoot,
      configFile: false,
      plugins: [
        vinext({ disableAppRouter: true }),
        {
          name: "test:pages-server-top-level-await",
          apply: "build",
          renderChunk(code) {
            if (this.environment?.config.consumer !== "server") return null;
            return `${code}\nawait Promise.resolve();\n`;
          },
        },
      ],
      logLevel: "silent",
    });
    await builder.buildApp();
    await fsp.cp(buildOutDir, deployOutDir, { recursive: true });
    canonicalDeployOutDir = toSlash(await fsp.realpath(deployOutDir));

    const serverEntry = await fsp.readFile(path.join(deployOutDir, "server", "entry.js"), "utf8");
    expect(serverEntry).toContain("await ");
    expect(serverEntry).toContain("import.meta.dirname");

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    prodServer = unwrapStartedProdServer(
      await startProdServer({
        port: 0,
        host: "127.0.0.1",
        outDir: deployOutDir,
      }),
    );
    const addr = prodServer.address() as { port: number };
    prodUrl = `http://127.0.0.1:${addr.port}`;
  }, 120000);

  afterAll(async () => {
    if (prodServer) {
      await new Promise<void>((resolve) => prodServer!.close(() => resolve()));
    }
    if (tmpDir) {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  // Next's Node-target webpack bundle leaves __dirname relative to the emitted
  // chunk, so relocating the output also relocates the computed path. Do not
  // bake the build machine's node_modules path into a deployable bundle.
  it("keeps CommonJS globals relative to the deployed server chunk", async () => {
    const res = await fetch(`${prodUrl}/cjs-dependency-globals`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toContain(`<p id="runtime-path">${canonicalDeployOutDir}/server/runtime.js</p>`);
    expect(html).not.toContain("/node_modules/");
  });
});

describe("Production server middleware (Pages Router)", () => {
  let outDir: string;
  let prodServer: import("node:http").Server | undefined;
  let prodUrl: string;

  beforeAll(async () => {
    outDir = await buildPagesFixtureToFreshOutDir(FIXTURE_DIR, "vinext-pages-prod-middleware-");

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    prodServer = unwrapStartedProdServer(
      await startProdServer({
        port: 0,
        host: "127.0.0.1",
        outDir,
      }),
    );
    const addr = prodServer.address() as { port: number };
    prodUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (prodServer) {
      await new Promise<void>((resolve) => prodServer!.close(() => resolve()));
    }
    if (outDir) {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  // Next.js 308s any raw path containing a backslash or a repeated slash to
  // the collapsed path (base-server.ts / resolve-routes.ts).
  it("redirects repeated slashes and backslashes like Next.js", async () => {
    await expectRepeatedSlashRedirects(prodUrl);
  });

  // Ported from Next.js: test/integration/500-page/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/integration/500-page/test/index.test.ts
  it("answers a direct /500 request with 500", async () => {
    const res = await fetch(`${prodUrl}/500`);
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("custom pages/500");
  });

  it("never turns a same-origin double-slash middleware redirect protocol-relative", async () => {
    const res = await fetch(`${prodUrl}/mw-redirect-double-slash`, { redirect: "manual" });
    expect(res.status).toBe(307);
    // The trailingSlash: false rule strips the redirect target to the root;
    // it is never relativized to a protocol-relative `//`.
    expect(res.headers.get("location")).toBe("/");
  });

  it("supports res.appendHeader in API routes after middleware cookies in production", async () => {
    const res = await fetch(`${prodUrl}/api/append-header`);
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual(["mw=1; Path=/", "h=1; Path=/"]);
    expect(res.headers.get("x-multi")).toBe("a, b");
    await expect(res.json()).resolves.toEqual({
      ok: true,
      multi: ["a", "b"],
      headersMulti: ["a", "b"],
    });
  });

  // Like Next.js, a trailing-slash API request is redirected before
  // middleware runs, so its exact-pathname branch still applies.
  it("redirects a trailing-slash API route request before middleware in production", async () => {
    const res = await fetch(`${prodUrl}/api/append-header/?a=1`, { redirect: "manual" });
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("/api/append-header?a=1");
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(res.headers.get("x-custom-middleware")).toBeNull();

    const followed = await fetch(`${prodUrl}/api/append-header/`);
    expect(followed.status).toBe(200);
    expect(followed.url).toBe(`${prodUrl}/api/append-header`);
    expect(followed.headers.getSetCookie()).toEqual(["mw=1; Path=/", "h=1; Path=/"]);
  });

  // The Pages Router counterpart of Next.js' test/e2e/og-api/index.test.ts
  // ("should work in app route in node runtime after image optimization"):
  // Next.js runs a local source through its own request handler
  // (fetchInternalImage), so an API route's body is optimized like a file.
  it("serves a /_next/image source an API route sends, without the route's cookie", async () => {
    const res = await fetch(`${prodUrl}/_next/image?url=%2Fapi%2Fpixel%2Fsource-1&w=640&q=75`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-nextjs-cache")).toBe("MISS");
    expect(res.headers.get("set-cookie")).toBeNull();
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  // Next.js answers the image's ETag with a 304 (sendEtagResponse), from the
  // request headers after middleware's overrides, so a validator middleware
  // removes yields a 200. fetch() adds `Cache-Control: no-cache` to a
  // conditional request, so these go over raw HTTP like a browser's.
  it("checks an API route /_next/image source's ETag against middleware's request headers", async () => {
    const imageUrl = new URL(`${prodUrl}/_next/image?url=%2Fapi%2Fpixel%2Fetag&w=640&q=75`);
    const first = await fetch(imageUrl);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^[\w-]+$/);
    await first.arrayBuffer();

    const revalidate = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        httpGet(imageUrl, { headers: { "If-None-Match": etag!, ...headers } }, (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode ?? 0));
        }).on("error", reject);
      });
    expect(await revalidate({})).toBe(304);
    expect(await revalidate({ "x-mw-drop-if-none-match": "1" })).toBe(200);
  });

  // Next.js's optimizer fetches a public file through its static handler and
  // serves it with that response's ETag base64url-encoded (extractEtag),
  // unquoted, answering it with a 304 (sendEtagResponse).
  it("sends a public /_next/image source's ETag encoded and answers it with a 304", async () => {
    const direct = await fetch(`${prodUrl}/heart.png`);
    const fileEtag = direct.headers.get("etag");
    expect(fileEtag).toMatch(/^W\/"/);
    await direct.arrayBuffer();

    const imageUrl = new URL(`${prodUrl}/_next/image?url=%2Fheart.png&w=64&q=75`);
    const first = await fetch(imageUrl);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toBe(Buffer.from(fileEtag!).toString("base64url"));
    expect(first.headers.get("last-modified")).toBeNull();
    await first.arrayBuffer();

    const revalidate = (url: URL, headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        httpGet(url, { headers }, (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode ?? 0));
        }).on("error", reject);
      });
    expect(await revalidate(imageUrl, { "If-None-Match": etag! })).toBe(304);
    expect(await revalidate(imageUrl, { "If-None-Match": `W/${etag}` })).toBe(304);
    // The 304 has only the headers Next.js sets before sendEtagResponse ends it.
    const notModifiedHeaders = await new Promise<Record<string, unknown>>((resolve, reject) => {
      httpGet(imageUrl, { headers: { "If-None-Match": etag! } }, (response) => {
        response.resume();
        response.on("end", () => resolve(response.headers));
      }).on("error", reject);
    });
    expect(notModifiedHeaders.etag).toBe(etag);
    expect(notModifiedHeaders.vary).toBe("Accept");
    expect(notModifiedHeaders["cache-control"]).toBe(first.headers.get("cache-control"));
    for (const name of [
      "content-security-policy",
      "content-disposition",
      "x-content-type-options",
      "content-type",
      "accept-ranges",
    ]) {
      expect(notModifiedHeaders[name], name).toBeUndefined();
    }
    expect(await revalidate(imageUrl, { "If-None-Match": fileEtag! })).toBe(200);
    // Next.js's image response has no Last-Modified, so fresh() never matches
    // If-Modified-Since, even beside a matching If-None-Match.
    const lastModified = direct.headers.get("last-modified")!;
    expect(await revalidate(imageUrl, { "If-Modified-Since": lastModified })).toBe(200);
    expect(
      await revalidate(imageUrl, { "If-None-Match": etag!, "If-Modified-Since": lastModified }),
    ).toBe(200);
    // The image handler reads the request headers after middleware's overrides.
    expect(
      await revalidate(imageUrl, { "If-None-Match": etag!, "x-mw-drop-if-none-match": "1" }),
    ).toBe(200);

    // Next.js's static handler keeps an ETag `headers()` set, and extractEtag
    // encodes that one.
    const stagedUrl = new URL(`${prodUrl}/_next/image?url=%2Fheart.png%3Fetag%3Dstaged&w=64&q=75`);
    const staged = await fetch(stagedUrl);
    expect(staged.status).toBe(200);
    const stagedEtag = staged.headers.get("etag");
    expect(stagedEtag).toBe(Buffer.from('"staged-source-etag"').toString("base64url"));
    await staged.arrayBuffer();
    expect(await revalidate(stagedUrl, { "If-None-Match": stagedEtag! })).toBe(304);
  });

  // Next.js' fetchInternalImage runs the source with the image request's
  // method, and HEAD as GET.
  it("runs an API route /_next/image source with the image request's method", async () => {
    const imageUrl = `${prodUrl}/_next/image?url=%2Fapi%2Fimage-route-source%2Fmethod&w=64&q=75`;
    const post = await fetch(imageUrl, { method: "POST" });
    expect(post.status).toBe(200);
    expect(post.headers.get("content-type")).toBe("image/png");
    await post.arrayBuffer();

    for (const method of ["GET", "HEAD"]) {
      const res = await fetch(imageUrl, { method });
      expect(res.status, method).toBe(400);
      await res.arrayBuffer();
    }
  });

  // Next.js' fetchInternalImage reads any 2xx source, and refuses one with no
  // body as an invalid internal response.
  it("refuses an API route's empty success as an invalid internal /_next/image source", async () => {
    for (const status of [200, 204, 205]) {
      const res = await fetch(
        `${prodUrl}/_next/image?url=%2Fapi%2Fimage-route-source-empty%2F${status}&w=64&q=75`,
      );
      expect(res.status, String(status)).toBe(400);
      expect(await res.text(), String(status)).toBe(
        '"url" parameter is valid but internal response is invalid',
      );
    }
  });

  it("refuses an API route's SVG and a page's HTML as a /_next/image source", async () => {
    const svg = await fetch(
      `${prodUrl}/_next/image?url=%2Fapi%2Fimage-route-source%2Fsvg&w=64&q=75`,
    );
    expect(svg.status).toBe(400);
    expect(await svg.text()).toBe('"url" parameter is valid but image type is not allowed');

    const html = await fetch(`${prodUrl}/_next/image?url=%2Fabout&w=64&q=75`);
    expect(html.status).toBe(400);
    expect(html.headers.get("content-type") ?? "").not.toContain("text/html");
    expect(await html.text()).toBe("The requested resource isn't a valid image.");
  });

  // Ported from Next.js: test/e2e/image-optimizer/util.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/image-optimizer/util.ts
  // ("should error if the resource isn't a valid image", "should not allow html
  // because detectContentType returns null").
  it("refuses a public file that is no image as an invalid /_next/image source", async () => {
    for (const source of ["/dedupe-script.js", "/html-alias.html"]) {
      const res = await fetch(`${prodUrl}/_next/image?url=${encodeURIComponent(source)}&w=64&q=75`);
      expect(res.status, source).toBe(400);
      expect(await res.text(), source).toBe("The requested resource isn't a valid image.");
    }

    const svg = await fetch(`${prodUrl}/_next/image?url=%2Flogo.svg&w=64&q=75`);
    expect(svg.status).toBe(400);
    expect(await svg.text()).toBe('"url" parameter is valid but image type is not allowed');
  });

  // Next.js' detectContentType types a source by its bytes, not its name.
  it("answers a refused public file as its bytes are typed, not its extension", async () => {
    const svgAsText = await fetch(`${prodUrl}/_next/image?url=%2Fsvg-as-text.txt&w=64&q=75`);
    expect(svgAsText.status).toBe(400);
    expect(await svgAsText.text()).toBe('"url" parameter is valid but image type is not allowed');

    const textAsSvg = await fetch(`${prodUrl}/_next/image?url=%2Ftext-as-image.svg&w=64&q=75`);
    expect(textAsSvg.status).toBe(400);
    expect(await textAsSvg.text()).toBe("The requested resource isn't a valid image.");
  });

  it("rejects res.appendHeader after the API route wrote its headers in production", async () => {
    const res = await fetch(`${prodUrl}/api/append-header-after-write`);
    expect(res.status).toBe(200);
    expect(res.headers.has("x-late")).toBe(false);
    expect(await res.text()).toBe("start:ERR_HTTP_HEADERS_SENT");
  });

  // Next.js proxies a next.config external rewrite without the headers it
  // staged, and sets the upstream's headers over a middleware rewrite's.
  it.each(EXTERNAL_REWRITE_HEADER_CASES)(
    "applies config and middleware headers to external rewrites like Next.js for $path in production",
    async ({ path: requestPath, ...expected }) => {
      expect(await requestExternalRewriteHeaders(prodUrl, requestPath)).toEqual({
        status: 200,
        cacheControl: "public, max-age=60",
        upstreamHeader: "1",
        ...expected,
      });
    },
  );

  // Next.js forwards the fields a client names in Connection, so the client
  // can neither drop middleware's request headers nor fail the proxy.
  it.each(EXTERNAL_REWRITE_PATHS)(
    "keeps request headers the client names in Connection for %s in production",
    async (requestPath) => {
      expect(await requestExternalRewriteWithConnectionTokens(prodUrl, requestPath)).toEqual({
        status: 200,
        middlewareRequestHeader: "1",
        clientNominatedHeader: "1",
      });
    },
  );

  // Next.js stages next.config headers before middleware, and middleware's
  // own Set-Cookie replaces a config one.
  it.each([
    { path: "/config-cookie-page", cookies: ["config-cookie=1; Path=/"] },
    { path: "/config-cookie-page?middleware-cookie", cookies: ["middleware-cookie=1; Path=/"] },
    { path: "/config-cookie-page?empty-middleware-cookie", cookies: ["config-cookie=1; Path=/"] },
    { path: "/config-cookie-redirect", cookies: ["config-cookie=1; Path=/"] },
    { path: "/config-cookie-redirect?middleware-cookie", cookies: ["middleware-cookie=1; Path=/"] },
    {
      path: "/config-cookie-redirect?empty-middleware-cookie",
      cookies: ["config-cookie=1; Path=/"],
    },
    {
      path: "/config-cookie-response?empty-middleware-cookie",
      cookies: ["config-cookie=1; Path=/"],
    },
    { path: "/config-cookie-response", cookies: ["config-cookie=1; Path=/"] },
    { path: "/config-cookie-response?middleware-cookie", cookies: ["middleware-cookie=1; Path=/"] },
  ])(
    "orders next.config Set-Cookie like Next.js for $path in production",
    async ({ path, cookies }) => {
      // Read raw headers: fetch() hides an empty Set-Cookie line.
      const rawCookies = await new Promise<string[]>((resolve, reject) => {
        httpGet(`${prodUrl}${path}`, (res) => {
          res.resume();
          resolve(res.headers["set-cookie"] ?? []);
        }).on("error", reject);
      });
      expect(rawCookies).toEqual(cookies);
    },
  );

  it("redirects /old-page to /about via middleware", async () => {
    const res = await fetch(`${prodUrl}/old-page`, { redirect: "manual" });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/about");
  });

  // Next.js `next start` sends `text/html; charset=utf-8` for every HTML
  // response (SSR and prerendered alike); browsers must not have to guess
  // the encoding of non-ASCII page content.
  it("serves HTML with an explicit utf-8 charset in the Content-Type", async () => {
    const res = await fetch(`${prodUrl}/about`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  it("serves getServerSideProps HTML with an explicit utf-8 charset", async () => {
    const res = await fetch(`${prodUrl}/gssp-dedup-test`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  // Next.js sends middleware cookies before the edge API route's own, and
  // never sends NextResponse's internal x-middleware-set-cookie copy.
  it("sends only Set-Cookie for middleware and edge API NextResponse cookies in production", async () => {
    const res = await fetch(`${prodUrl}/api/edge-next-response-cookie?mw=1`);
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual([
      "mw-edge=1; Path=/; HttpOnly",
      "edge-session=abc123; Path=/; HttpOnly",
    ]);
    expect(res.headers.get("x-middleware-set-cookie")).toBeNull();
  });

  // Ported from Next.js: test/e2e/middleware-general/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-general/test/index.test.ts
  it("passes middleware rewrite search params to Pages Router edge API nextUrl in production", async () => {
    const res = await fetch(`${prodUrl}/api/edge-search-params?a=b`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      a: "b",
      foo: "bar",
    });
  });

  it("preserves the original pathname and adds route params for rewritten edge APIs in production", async () => {
    const res = await fetch(`${prodUrl}/edge-api-rewrite/id-1?a=b`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      pathname: "/edge-api-rewrite/id-1",
      query: {
        a: "b",
        foo: "bar",
        id: "id-1",
      },
    });
  });

  // Next.js keeps no fetch state outside a work store (patch-fetch.ts returns
  // originFetch), so a Pages API route's fetches must not pile up for the
  // life of the process or carry their no-store into later requests.
  it("keeps no process-wide fetch state from Pages API route fetches in production", async () => {
    // A page render installs the fetch patch for the whole process.
    expect((await fetch(`${prodUrl}/about`)).status).toBe(200);

    const id = `fallback-${Date.now()}`;
    const res = await fetch(`${prodUrl}/api/fetch-request-url?id=${id}`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ id });

    const fallback = (globalThis as Record<PropertyKey, unknown>)[
      Symbol.for("vinext.fetchCache.fallback")
    ] as { dynamicFetchUrls: Set<string>; currentFetchRevalidate: number | null };
    // Only the route's own outgoing fetches, not this test's request to it.
    const routeFetchUrls = [...fallback.dynamicFetchUrls].filter(
      (url) => url.startsWith("http://127.0.0.1:9/upstream?") && url.includes(id),
    );
    expect(routeFetchUrls).toEqual([]);
    expect(fallback.currentFetchRevalidate).toBeNull();
  });

  // Refs #1463: prod-server parity for the dev-server 405 check. POST to a
  // static Pages Router page must return 405 + Allow: GET, HEAD.
  // Ported from Next.js: test/e2e/prerender.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/prerender.test.ts
  // ('should respond with 405 for POST to static page').
  it("returns 405 with Allow: GET, HEAD on POST to a static Pages page (prod)", async () => {
    const res = await fetch(`${prodUrl}/about`, { method: "POST" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
    expect(await res.text()).toContain("Method Not Allowed");
  });

  // Next.js 16.2.7 `next start` (webpack and Turbopack) renders Pages for
  // TRACE: only route handlers and middleware build a Fetch Request. Node
  // can't build one for TRACE, so the prod server carries it under a stand-in.
  // fetch() forbids TRACE, so the requests go through node:http.
  it("serves raw TRACE requests to Pages pages and API routes (prod)", async () => {
    const trace = (requestPath: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest(`${prodUrl}${requestPath}`, { method: "TRACE" }, (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (body += chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on("error", reject);
        req.end();
      });

    const ssr = await trace("/ssr");
    expect(ssr.status).toBe(200);
    expect(ssr.body).toContain("Hello from getServerSideProps");

    const staticPage = await trace("/about");
    expect(staticPage.status).toBe(405);
    expect(staticPage.body).toContain("Method Not Allowed");

    const api = await trace("/api/hello");
    expect(api.status).toBe(200);
    expect(JSON.parse(api.body)).toEqual({ message: "Hello from API!" });
  });

  it("returns 405 with Allow: GET, HEAD on POST to an existing public file (prod)", async () => {
    const res = await fetch(`${prodUrl}/dedupe-script.js`, { method: "POST" });

    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
    expect(await res.text()).toBe("Method Not Allowed");
  });

  // Regression for #1331: after a middleware rewrite, the rewrite target
  // must go through full route resolution where static routes win over
  // dynamic catch-alls. Without the fix the `[id]` dynamic page captures
  // the rewrite target and renders "Dynamic route" with id="rewrite-me".
  it("middleware rewrite resolves static index over [id] dynamic route in production", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-mw-rewrite-priority-prod-"));
    writeMiddlewareRewritePriorityFixture(tmpDir);

    let prodServer: import("node:http").Server | undefined;
    try {
      await build({
        root: tmpDir,
        configFile: false,
        plugins: [vinext()],
        logLevel: "silent",
        build: {
          outDir: path.join(tmpDir, "dist", "server"),
          ssr: "virtual:vinext-server-entry",
          rolldownOptions: { output: { entryFileNames: "entry.js" } },
        },
      });
      await build({
        root: tmpDir,
        configFile: false,
        plugins: [vinext()],
        logLevel: "silent",
        build: {
          outDir: path.join(tmpDir, "dist", "client"),
          manifest: true,
          ssrManifest: true,
          rolldownOptions: { input: "virtual:vinext-client-entry" },
        },
      });

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      prodServer = unwrapStartedProdServer(
        await startProdServer({
          port: 0,
          host: "127.0.0.1",
          outDir: path.join(tmpDir, "dist"),
        }),
      );
      const addr = prodServer.address() as { port: number };
      const tempProdUrl = `http://127.0.0.1:${addr.port}`;

      const indexRes = await fetch(`${tempProdUrl}/rewrite-me/`);
      expect(indexRes.status).toBe(200);
      const indexHtml = await indexRes.text();
      // `id="home"` is unique to `pages/index.tsx`; ssr-page also says
      // "Hello World" so this disambiguates that the index rendered.
      expect(indexHtml).toContain('id="home"');
      expect(indexHtml).toContain("Hello World");
      expect(indexHtml).not.toContain("Dynamic route");

      const aboutRes = await fetch(`${tempProdUrl}/rewrite-to-about/`);
      expect(aboutRes.status).toBe(200);
      const aboutHtml = await aboutRes.text();
      expect(aboutHtml).toContain("About Page");
      expect(aboutHtml).not.toContain("Dynamic route");

      // Next.js parity: with trailingSlash: true and a [id] dynamic root,
      // `/rewrite-1/` matches `[id]` but afterFiles config rewrites must
      // still rewrite it to /ssr-page, and the rewrite target must resolve
      // to the static ssr-page rather than back into [id].
      const cfgRes = await fetch(`${tempProdUrl}/rewrite-1/`);
      expect(cfgRes.status).toBe(200);
      const cfgHtml = await cfgRes.text();
      // `id="ssr"` is unique to `pages/ssr-page.tsx`; `pages/index.tsx`
      // also says "Hello World" so this disambiguates that the rewrite
      // target rendered (not the index, not the dynamic [id]).
      expect(cfgHtml).toContain('id="ssr"');
      expect(cfgHtml).toContain("Hello World");
      expect(cfgHtml).not.toContain("Dynamic route");
    } finally {
      await new Promise<void>((resolve) => prodServer?.close(() => resolve()) ?? resolve());
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not collapse encoded slashes onto nested routes in production", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-encoded-prod-"));
    writeEncodedSlashPagesFixture(tmpDir);

    let prodServer: import("node:http").Server | undefined;
    try {
      await build({
        root: tmpDir,
        configFile: false,
        plugins: [vinext()],
        logLevel: "silent",
        build: {
          outDir: path.join(tmpDir, "dist", "server"),
          ssr: "virtual:vinext-server-entry",
          rolldownOptions: { output: { entryFileNames: "entry.js" } },
        },
      });
      await build({
        root: tmpDir,
        configFile: false,
        plugins: [vinext()],
        logLevel: "silent",
        build: {
          outDir: path.join(tmpDir, "dist", "client"),
          manifest: true,
          ssrManifest: true,
          rolldownOptions: { input: "virtual:vinext-client-entry" },
        },
      });

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      prodServer = unwrapStartedProdServer(
        await startProdServer({
          port: 0,
          host: "127.0.0.1",
          outDir: path.join(tmpDir, "dist"),
        }),
      );
      const addr = prodServer.address() as { port: number };
      const tempProdUrl = `http://127.0.0.1:${addr.port}`;

      const encodedRes = await fetch(`${tempProdUrl}/a%2Fb`);
      expect(encodedRes.status).toBe(404);
      expect(encodedRes.headers.get("x-encoded-slash-matcher")).toBe("matched");
      expect(await encodedRes.text()).not.toContain("nested blocked");

      const nestedRes = await fetch(`${tempProdUrl}/a/b`);
      expect(nestedRes.status).toBe(418);
      expect(await nestedRes.text()).toBe("nested blocked");
    } finally {
      await new Promise<void>((resolve) => prodServer?.close(() => resolve()) ?? resolve());
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("preserves Set-Cookie headers on middleware redirect", async () => {
    const res = await fetch(`${prodUrl}/redirect-with-cookies`, {
      redirect: "manual",
    });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/about");
    // Middleware sets mw-session and mw-theme cookies on this redirect.
    // These must survive into the production response — not be dropped.
    const cookies = res.headers.getSetCookie();
    expect(cookies.some((c: string) => c.includes("mw-session=abc123"))).toBe(true);
    expect(cookies.some((c: string) => c.includes("mw-theme=dark"))).toBe(true);
  });

  it("adds middleware CSP nonces to production Pages Router scripts and preloads", async () => {
    const res = await fetch(`${prodUrl}/dynamic-page?mw-csp-nonce=pages-prod`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(
      "script-src 'nonce-pages-prod' 'strict-dynamic';",
    );

    const html = await res.text();
    expect(html).toContain(
      '<script id="__NEXT_DATA__" type="application/json" nonce="pages-prod">',
    );
    expect(html).toMatch(/<script type="module" defer nonce="pages-prod" src="\/[^"]+"/);
    expect(html).toMatch(/<link rel="modulepreload" nonce="pages-prod" href="\/[^"]+"/);
  });

  // Ported from Next.js: test/e2e/optimized-loading/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/optimized-loading/test/index.test.ts
  //
  // Regression for #1519: optimized loading is enabled by default in Next.js
  // (`experimental.disableOptimizedLoading: false`). Page scripts must be
  // emitted with `defer` in <head>, not as plain scripts at the end of <body>
  // (and never as `async`). The Next.js E2E asserts both `script[async]
  // .length === 0` and `head script[defer].length > 0`.
  it("emits page scripts with defer in <head> by default (optimized loading)", async () => {
    const res = await fetch(`${prodUrl}/`);
    expect(res.status).toBe(200);
    const html = await res.text();

    // No async script tags (matches `script[async].length === 0` upstream).
    expect(html).not.toMatch(/<script[^>]*\sasync(\s|>|=)/);

    // Locate the head so we can search just that slice for defer scripts.
    const headEnd = html.indexOf("</head>");
    expect(headEnd).toBeGreaterThan(-1);
    const head = html.slice(0, headEnd);

    // Matches `head script[defer].length > 0` upstream.
    const deferInHead = head.match(/<script[^>]*\sdefer(\s|>|=)[^>]*>/g) ?? [];
    expect(deferInHead.length).toBeGreaterThan(0);
  });

  it("does not serve cached production Pages ISR HTML to CSP nonce requests", async () => {
    const first = await fetch(`${prodUrl}/isr-test`);
    expect(first.status).toBe(200);
    expect(first.headers.get("x-vinext-cache")).toBe("MISS");
    const firstHtml = await first.text();
    expect(firstHtml).not.toContain("nonce=");

    const second = await fetch(`${prodUrl}/isr-test?mw-csp-nonce=pages-prod-isr`);
    expect(second.status).toBe(200);
    expect(second.headers.get("content-security-policy")).toBe(
      "script-src 'nonce-pages-prod-isr' 'strict-dynamic';",
    );
    expect(second.headers.get("cache-control")).toBe("no-store, must-revalidate");
    expect(second.headers.get("x-vinext-cache")).toBeNull();
    const secondHtml = await second.text();
    expect(secondHtml).toContain(
      '<script id="__NEXT_DATA__" type="application/json" nonce="pages-prod-isr">',
    );
  });

  it("rewrites /rewritten to render /ssr content", async () => {
    const res = await fetch(`${prodUrl}/rewritten`);
    expect(res.status).toBe(200);
    const html = await res.text();
    // /rewritten should serve the content of /ssr page
    expect(html).toContain("Server-Side Rendered");
  });

  // Ported from Next.js: test/e2e/middleware-rewrites/test/index.test.ts
  // ('should rewrite to fallback: true page successfully').
  // Refs #1331: post-rewrite fallback: true must render the loading shell.
  it("renders the loading shell when middleware/route targets an unlisted fallback: true path", async () => {
    const res = await fetch(`${prodUrl}/products/never-built`);
    expect(res.status).toBe(200);
    const html = await res.text();
    // Page renders its fallback branch (the slug is not in getStaticPaths).
    expect(html).toContain("Loading product...");
    // Full-data branch must not have rendered — getStaticProps was skipped.
    expect(html).not.toMatch(/Product ID:.*never-built/);
    const match = html.match(
      /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
    );
    expect(match).toBeTruthy();
    const nextData = JSON.parse(match![1]);
    expect(nextData.isFallback).toBe(true);
    expect(nextData.props).toEqual({ pageProps: {} });
  });

  // Ported from Next.js: test/e2e/middleware-rewrites/test/index.test.ts
  // ('should handle middleware rewrite with body correctly').
  // Refs #1331: POST bodies must reach the upstream when middleware
  // externally rewrites the request.
  it("forwards the POST body to the upstream on external middleware rewrites", async () => {
    const { createServer: createHttpServer } = await import("node:http");
    const upstream = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const received = Buffer.concat(chunks);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(received);
      });
    });

    try {
      await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
      const addr = upstream.address();
      if (typeof addr === "string" || addr === null) throw new Error("Expected upstream port");

      const body = JSON.stringify({ hello: "world" });
      const res = await fetch(`${prodUrl}/external-middleware-rewrite-body`, {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "x-middleware-test-rewrite-target": `http://127.0.0.1:${addr.port}/echo-body`,
        },
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(body);
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  // Ported from Next.js: test/e2e/middleware-rewrites/test/index.test.ts
  // ('should handle middleware rewrite with body and headers correctly').
  // Refs #1331: `NextResponse.rewrite(url, { request: { headers } })` request
  // header overrides must propagate to the proxied upstream request.
  it("forwards middleware-overridden request headers on external middleware rewrites", async () => {
    const { createServer: createHttpServer } = await import("node:http");
    const upstream = createHttpServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ headers: req.headers }));
    });

    try {
      await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
      const addr = upstream.address();
      if (typeof addr === "string" || addr === null) throw new Error("Expected upstream port");

      const res = await fetch(`${prodUrl}/external-middleware-rewrite-with-headers`, {
        headers: {
          "x-middleware-test-rewrite-target": `http://127.0.0.1:${addr.port}/echo-headers`,
        },
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { headers: Record<string, string> };
      expect(json.headers["x-hello-from-middleware1"]).toBe("hello");
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  // Ported from Next.js: test/e2e/middleware-rewrites/test/index.test.ts
  // ('should rewrite to the external url for incoming data request
  //  externally rewritten'). Refs #1331: a `_next/data/<buildId>/<page>.json`
  // request whose middleware rewrites to an external URL must proxy through
  // — the data-request path is not allowed to short-circuit external rewrites.
  it("proxies through to upstream when an external middleware rewrite hits a data request", async () => {
    const { createServer: createHttpServer } = await import("node:http");
    const upstream = createHttpServer((_, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><html><body>External Domain</body></html>");
    });

    try {
      await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
      const addr = upstream.address();
      if (typeof addr === "string" || addr === null) throw new Error("Expected upstream port");

      const res = await fetch(`${prodUrl}/_next/data/test-build-id/data-external-rewrite.json`, {
        headers: {
          "x-nextjs-data": "1",
          "x-middleware-test-rewrite-target": `http://127.0.0.1:${addr.port}/data`,
        },
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("External Domain");
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("keeps a getServerSideProps redirect's 307 over middleware's status in production", async () => {
    const res = await fetch(`${prodUrl}/middleware-status-gssp-redirect`, { redirect: "manual" });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/gssp-redirect-target");
  });

  // Ported from Next.js: fetchInternalImage follows a local source's redirect
  // (packages/next/src/server/image-optimizer.ts).
  // A source with no image extension is routed before its type is checked.
  // Ported from Next.js: test/e2e/image-optimizer-internal-redirect
  // ("should follow a relative redirect from a relative image src").
  it("follows a redirect middleware answers an image source with", async () => {
    for (const source of ["/image-source-redirect.png", "/image-source-redirect"]) {
      const res = await fetch(
        `${prodUrl}/_next/image?url=${encodeURIComponent(source)}&w=640&q=75`,
        { headers: { accept: "image/webp" } },
      );
      expect(res.status, source).toBe(200);
      expect(res.headers.get("content-type"), source).toContain("image/png");
      await res.arrayBuffer();
    }
  });

  // Next.js reads `isStatic`, which makes the image immutable, from the
  // requested URL in validateParams, before fetchInternalImage follows a
  // redirect (packages/next/src/server/image-optimizer.ts). A URL that
  // redirects to a build asset keeps a must-revalidate policy.
  it("serves a build asset an image source redirects to without the immutable policy", async () => {
    const page = await (await fetch(`${prodUrl}/image-source-redirect-asset`)).text();
    const asset = page.match(/src="(\/_next\/static\/media\/[^"]+\.png)"/)?.[1];
    expect(asset).toBeTruthy();
    const imagePath = (source: string) =>
      `${prodUrl}/_next/image?url=${encodeURIComponent(source)}&w=640&q=75`;

    const direct = await fetch(imagePath(asset!));
    expect(direct.status).toBe(200);
    expect(direct.headers.get("cache-control")).toBe("public, max-age=315360000, immutable");
    await direct.arrayBuffer();

    // Next.js serves a static file to GET and HEAD only (router-server.ts
    // answers any other method with 405), and fetchInternalImage keeps that
    // status, so a POST's build asset source is refused with it.
    const post = await fetch(imagePath(asset!), { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBeNull();
    expect(await post.text()).toBe('"url" parameter is valid but internal response is invalid');

    const redirected = await fetch(imagePath(`/image-source-redirect-to${asset}`));
    expect(redirected.status).toBe(200);
    expect(redirected.headers.get("content-type")).toContain("image/png");
    expect(redirected.headers.get("cache-control")).toBe(
      "public, max-age=31536000, must-revalidate",
    );
    await redirected.arrayBuffer();

    // The inverse: a build asset URL that redirects to a public file stays
    // immutable, as `isStatic` is read from the URL requested.
    const alias = await fetch(imagePath("/_next/static/media/image-source-alias.png"));
    expect(alias.status).toBe(200);
    expect(alias.headers.get("content-type")).toContain("image/png");
    expect(alias.headers.get("cache-control")).toBe("public, max-age=315360000, immutable");
    await alias.arrayBuffer();

    // Next.js' `isStatic` covers the build's media output only, so another
    // static-shaped URL that redirects keeps the must-revalidate policy.
    const nonMediaAlias = await fetch(imagePath("/_next/static/image-source-alias.png"));
    expect(nonMediaAlias.status).toBe(200);
    expect(nonMediaAlias.headers.get("cache-control")).toMatch(/must-revalidate$/);
    await nonMediaAlias.arrayBuffer();
  });

  // Ported from Next.js: fetchInternalImage rejects a source's status outside
  // 200-299 before it checks the type (packages/next/src/server/image-optimizer.ts).
  it("keeps the 404 of a missing build asset source with a non-image extension", async () => {
    const res = await fetch(
      `${prodUrl}/_next/image?url=${encodeURIComponent("/_next/static/missing.js")}&w=640&q=75`,
      { headers: { accept: "image/webp" } },
    );
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('"url" parameter is valid but internal response is invalid');
  });

  // Ported from Next.js: fetchInternalImage runs the route a local source
  // reaches and rejects its status outside 200-299
  // (packages/next/src/server/image-optimizer.ts).
  it("keeps the status a page or API route answers an image source with", async () => {
    for (const [source, status] of [
      // getServerSideProps returns `notFound: true`.
      ["/posts/missing", 404],
      // The API route answers 400 without a `kind`.
      ["/api/custom-revalidate-cache", 400],
    ] as const) {
      const res = await fetch(
        `${prodUrl}/_next/image?url=${encodeURIComponent(source)}&w=640&q=75`,
        { headers: { accept: "image/webp" } },
      );
      expect(res.status, source).toBe(status);
      expect(await res.text(), source).toBe(
        '"url" parameter is valid but internal response is invalid',
      );
    }
  });

  it("does not answer an image source with middleware's status when a matched page overrides it", async () => {
    // Middleware's 404 is not final: the page's getServerSideProps redirect
    // keeps its 307, which is followed to an HTML page, an invalid image.
    const res = await fetch(
      `${prodUrl}/_next/image?url=${encodeURIComponent("/middleware-status-gssp-redirect.png")}&w=640&q=75`,
      { headers: { accept: "image/webp" } },
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toBe("The requested resource isn't a valid image.");
  });

  // Ported from Next.js: test/e2e/middleware-rewrites/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-rewrites/test/index.test.ts
  it("preserves upstream status for external middleware rewrites in production", async () => {
    const { createServer: createHttpServer } = await import("node:http");
    const upstream = createHttpServer((_, res) => {
      res.writeHead(418, { "content-type": "text/plain" });
      res.end("upstream status");
    });

    try {
      await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
      const addr = upstream.address();
      if (typeof addr === "string" || addr === null) throw new Error("Expected upstream port");

      const res = await fetch(`${prodUrl}/external-middleware-rewrite-status`, {
        headers: {
          "x-middleware-test-rewrite-target": `http://127.0.0.1:${addr.port}/external`,
        },
      });
      expect(res.status).toBe(418);
      expect(await res.text()).toBe("upstream status");
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  // Ported from Next.js:
  // test/e2e/app-dir/rewrites-redirects/rewrites-redirects.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/rewrites-redirects/rewrites-redirects.test.ts
  // and
  // test/e2e/middleware-rewrites/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-rewrites/test/index.test.ts
  it("applies next.config.js headers using the pre-middleware pathname after a rewrite", async () => {
    const res = await fetch(`${prodUrl}/headers-before-middleware-rewrite`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-rewrite-source-header")).toBe("1");
    const html = await res.text();
    expect(html).toContain("Server-Side Rendered");
  });

  // Regression for cloudflare/vinext#1342: original request query params must
  // survive a middleware rewrite into the rewrite target's getServerSideProps.
  // Mirrors the dev-server coverage so the production prod-server is exercised.
  // Ported from Next.js: test/e2e/edge-pages-support/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/edge-pages-support/index.test.ts
  it("middleware rewrite preserves original query params into getServerSideProps in production", async () => {
    const res = await fetch(`${prodUrl}/mw-rewrite-query?hello=world`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const nextDataMatch = html.match(
      /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
    );
    expect(nextDataMatch).toBeTruthy();
    const nextData = JSON.parse(nextDataMatch![1]!);
    expect(nextData.props.pageProps.query).toMatchObject({ hello: "world" });
  });

  // Node's parser keeps a `#fragment` sent on the request line; Next.js drops
  // it before middleware runs.
  it("drops a request-line fragment before middleware in production", async () => {
    const http = await import("node:http");
    const { hostname, port } = new URL(prodUrl);
    const body = await new Promise<string>((resolve, reject) => {
      // A URL string would drop the fragment; `path` sends it as is.
      http
        .get({ hostname, port, path: "/mw-request-url?q=1#planted" }, (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (text += chunk));
          res.on("end", () => resolve(text));
        })
        .on("error", reject);
    });
    expect(JSON.parse(body)).toEqual({ url: `${prodUrl}/mw-request-url?q=1`, hash: "" });
  });

  it("middleware rewrite to a dynamic route merges original query with route params in production", async () => {
    const res = await fetch(`${prodUrl}/mw-rewrite-dynamic-query?hello=world`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const nextDataMatch = html.match(
      /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
    );
    expect(nextDataMatch).toBeTruthy();
    const nextData = JSON.parse(nextDataMatch![1]!);
    expect(nextData.props.pageProps.query).toMatchObject({ id: "first", hello: "world" });
  });

  // Regression for cloudflare/vinext#1342 (production): middleware that
  // explicitly deletes search params from `request.nextUrl` and rewrites to
  // it must observe only the keys it kept. Dev coverage of the same shared
  // code path exists in the integration describe above; this proves the
  // prod-server path agrees.
  // Ported from Next.js: test/e2e/middleware-rewrites/test/index.test.ts
  // ("should clear query parameters")
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-rewrites/test/index.test.ts
  it("middleware rewrite respects searchParams.delete on the rewrite-target URL in production", async () => {
    const res = await fetch(`${prodUrl}/mw-clear-query-params?a=1&b=2&foo=bar&allowed=kept`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const nextDataMatch = html.match(
      /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
    );
    expect(nextDataMatch).toBeTruthy();
    const nextData = JSON.parse(nextDataMatch![1]!);
    expect(nextData.props.pageProps.query).toEqual({ allowed: "kept" });
  });

  // /_next/data fetch for a middleware-rewritten page must also surface the
  // original request query params in the JSON props envelope. Client-side
  // navigations go through this code path, so a regression here would silently
  // break query state after a rewrite even when the HTML render is correct.
  it("middleware rewrite preserves original query params on _next/data JSON in production", async () => {
    const res = await fetch(
      `${prodUrl}/_next/data/test-build-id/mw-rewrite-query.json?hello=world`,
      { headers: { "x-nextjs-data": "1" } },
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      pageProps: { query: Record<string, string | string[]> };
    };
    expect(data.pageProps.query).toMatchObject({ hello: "world" });
  });

  // Ported from Next.js:
  // test/e2e/app-dir/rewrites-redirects/rewrites-redirects.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/rewrites-redirects/rewrites-redirects.test.ts
  // and
  // test/e2e/middleware-rewrites/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-rewrites/test/index.test.ts
  it("applies next.config.js redirects before middleware rewrites in production", async () => {
    const res = await fetch(`${prodUrl}/redirect-before-middleware-rewrite`, {
      redirect: "manual",
    });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/about");
  });

  // Ported from Next.js:
  // test/e2e/app-dir/rewrites-redirects/rewrites-redirects.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/rewrites-redirects/rewrites-redirects.test.ts
  it("applies next.config.js redirects before middleware responses in production", async () => {
    const res = await fetch(`${prodUrl}/redirect-before-middleware-response`, {
      redirect: "manual",
    });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/about");
  });

  it("blocks /blocked with 403 via middleware", async () => {
    const res = await fetch(`${prodUrl}/blocked`);
    expect(res.status).toBe(403);
    expect(res.statusText).toBe("Blocked by Middleware");
    const text = await res.text();
    expect(text).toContain("Access Denied");
  });

  it("returns 500 when middleware throws", async () => {
    const res = await fetch(`${prodUrl}/middleware-throw`);
    expect(res.status).toBe(500);
  });

  it("sets x-custom-middleware header on matched requests", async () => {
    const res = await fetch(`${prodUrl}/about`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-custom-middleware")).toBe("active");
  });

  it("middleware request header overrides can delete credential headers before page handling", async () => {
    const res = await fetch(`${prodUrl}/header-override-delete`, {
      headers: {
        authorization: "Bearer secret",
        cookie: "a=1; b=2",
      },
    });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="authorization">null<');
    expect(html).toContain('id="cookie">null<');
    expect(html).toContain('id="middleware-header">hello-from-middleware<');
  });

  // Next.js re-adds the request's flight headers after middleware's
  // request-header override (server/web/adapter.ts: "Flight headers are not
  // overridable / removable so they are applied at the end").
  it("middleware request header overrides keep the request's flight headers", async () => {
    const res = await fetch(`${prodUrl}/flight-header-override`, {
      headers: { RSC: "1", "Next-Router-Prefetch": "1" },
    });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="rsc">1<');
    expect(html).toContain('id="prefetch">1<');
    expect(html).toContain('id="middleware-header">rebuilt<');
  });

  it("does not run middleware on /api routes", async () => {
    const res = await fetch(`${prodUrl}/api/hello`);
    expect(res.status).toBe(200);
    // Middleware matcher excludes /api, so no x-custom-middleware header
    expect(res.headers.get("x-custom-middleware")).toBeNull();
  });

  it("serves dotted dynamic API route segments in production", async () => {
    const res = await fetch(`${prodUrl}/api/users/alpha.beta`);
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data).toEqual({ user: { id: "alpha.beta", name: "User alpha.beta" } });
  });

  it("serves dotted dynamic page segments in production", async () => {
    const res = await fetch(`${prodUrl}/docs/release/v1.2`);
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).toContain("Docs");
    expect(html).toMatch(/Path:\s*(<!--\s*-->)?\s*release\/v1\.2/);
  });

  it("preserves invalid JSON failures for Pages API routes in production", async () => {
    const res = await fetch(`${prodUrl}/api/parse`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: `{"message":Invalid"}`,
    });

    expect(res.status).toBe(400);
    expect(res.statusText).toBe("Invalid JSON");
    expect(await res.text()).toBe("Invalid JSON");
  });

  it("preserves duplicate urlencoded body keys for Pages API routes in production", async () => {
    const res = await fetch(`${prodUrl}/api/parse`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "tag=a&tag=b&tag=c",
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tag: ["a", "b", "c"] });
  });

  it("parses empty urlencoded bodies for Pages API routes in production as {}", async () => {
    const res = await fetch(`${prodUrl}/api/parse`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "",
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  });

  it("parses empty JSON bodies for Pages API routes in production as {}", async () => {
    const res = await fetch(`${prodUrl}/api/parse`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "",
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  });

  it("parses application/ld+json bodies for Pages API routes in production", async () => {
    const res = await fetch(`${prodUrl}/api/parse`, {
      method: "POST",
      headers: { "Content-Type": "application/ld+json; charset=utf-8" },
      body: JSON.stringify({ title: "doc" }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ title: "doc" });
  });

  it("production object-form matcher requires has and missing conditions", async () => {
    const noHeaderRes = await fetch(`${prodUrl}/mw-object-gated`);
    expect(noHeaderRes.status).toBe(200);
    expect(noHeaderRes.headers.get("x-custom-middleware")).toBeNull();

    const blockedRes = await fetch(`${prodUrl}/mw-object-gated`, {
      headers: {
        "x-mw-allow": "1",
        Cookie: "mw-blocked=1",
      },
    });
    expect(blockedRes.status).toBe(200);
    expect(blockedRes.headers.get("x-custom-middleware")).toBeNull();

    const allowedRes = await fetch(`${prodUrl}/mw-object-gated`, {
      headers: { "x-mw-allow": "1" },
    });
    expect(allowedRes.status).toBe(200);
    expect(allowedRes.headers.get("x-custom-middleware")).toBe("active");
  });

  it("preserves binary API response bytes", async () => {
    const res = await fetch(`${prodUrl}/api/binary`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/octet-stream");

    const body = Buffer.from(await res.arrayBuffer());
    // Must match exactly: invalid UTF-8-leading bytes + null + ASCII tail.
    // This catches any accidental text() decode/re-encode in prod-server.
    expect(body.equals(Buffer.from([0xff, 0xfe, 0xfd, 0x00, 0x61, 0x62, 0x63]))).toBe(true);
  });

  it("preserves repeated urlencoded API body keys in production", async () => {
    const res = await fetch(`${prodUrl}/api/echo-body`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "a=1&a=2&b=3",
    });
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data).toEqual({ body: { a: ["1", "2"], b: "3" } });
  });

  it("returns 400 for malformed JSON API bodies in production", async () => {
    const res = await fetch(`${prodUrl}/api/echo-body`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: "{invalid json",
    });

    expect(res.status).toBe(400);
    expect(await res.text()).toBe("Invalid JSON");
  });

  it("sends Buffer payloads from res.send() as raw bytes in production", async () => {
    const res = await fetch(`${prodUrl}/api/send-buffer`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/octet-stream");
    expect(res.headers.get("content-length")).toBe("3");

    const body = Buffer.from(await res.arrayBuffer());
    expect(body.equals(Buffer.from([1, 2, 3]))).toBe(true);
  });

  it("defaults to application/octet-stream for API routes without Content-Type", async () => {
    const res = await fetch(`${prodUrl}/api/no-content-type`);
    expect(res.status).toBe(200);
    const ct = res.headers.get("content-type") ?? "";
    // Must NOT default to text/html, which would cause browsers to render
    // the response body as HTML. When the handler passes a string to
    // res.end(), the Response constructor sets text/plain automatically,
    // so we verify the dangerous text/html default is gone.
    expect(ct).not.toContain("text/html");
  });

  it("serves normal pages without middleware interference", async () => {
    const res = await fetch(`${prodUrl}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Hello, vinext!");
  });

  it("preserves content-length for getServerSideProps res.end() short-circuit responses in production", async () => {
    const res = await fetch(`${prodUrl}/ssr-res-end`);
    expect(res.status).toBe(202);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("content-length")).toBe("35");
    expect(await res.json()).toEqual({ ok: true, source: "gssp-res-end" });
  });

  // Regression test for #1459: Next.js supports a Promise value for `props`
  // returned from getServerSideProps. The prod worker entry must await it
  // before serialising into __NEXT_DATA__ / pageProps.
  it("awaits Promise-shaped getServerSideProps props in production", async () => {
    const res = await fetch(`${prodUrl}/ssr-promise-props`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("SSR Promise Props");
    expect(html).toContain("world");
    // React SSR inserts a `<!-- -->` comment between text and expressions.
    expect(html).toMatch(/count:\s*(<!--\s*-->)?\s*42/);
    expect(html).toMatch(/"pageProps":\s*\{[^}]*"hello":\s*"world"/);
  });

  it("returns 400 for malformed percent-encoded path (not crash)", async () => {
    const res = await fetch(`${prodUrl}/%E0%A4%A`);
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain("Bad Request");
  });

  it("returns 400 for bare percent sign in path (not crash)", async () => {
    const res = await fetch(`${prodUrl}/%`);
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain("Bad Request");
  });

  it("blocks access to .vite/ build metadata directory", async () => {
    // The .vite/ directory contains build manifests (ssr-manifest.json,
    // manifest.json) that should not be publicly accessible.
    const res = await fetch(`${prodUrl}/.vite/ssr-manifest.json`);
    expect(res.status).toBe(404);
  });

  it("blocks access to .vite/ with percent-encoded dot", async () => {
    // Ensure encoded variants like /%2Evite/ are also blocked
    const res = await fetch(`${prodUrl}/%2Evite/ssr-manifest.json`);
    expect(res.status).toBe(404);
  });

  // Ported from Next.js: test/e2e/app-dir/not-found-non-document-dynamic
  // (router-server.ts answers with `isNonHtmlSecFetchDest()`, Next.js 16.5).
  it("returns a plain-text 404 for subresource requests to unmatched routes", async () => {
    for (const dest of ["image", "font", "manifest", "script", "style"]) {
      for (const method of ["GET", "HEAD"]) {
        // A next.config rule sets a public Cache-Control on this path.
        const res = await fetch(`${prodUrl}/subresource-404/missing.png`, {
          method,
          headers: { "sec-fetch-dest": dest },
        });
        expect(res.status, `${method} ${dest}`).toBe(404);
        expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
        expect(res.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
        expect(await res.text()).toBe(method === "GET" ? "Not Found" : "");
      }
    }

    // Documents, frames and fetch() requests still get the custom 404 page.
    for (const dest of ["document", "iframe", "empty"]) {
      const res = await fetch(`${prodUrl}/nonexistent`, { headers: { "sec-fetch-dest": dest } });
      expect(res.status, dest).toBe(404);
      expect(await res.text()).toContain("404 - Page Not Found");
    }

    // As in Next.js, the request headers middleware leaves decide.
    const added = await fetch(`${prodUrl}/subresource-404/mw-add-dest.png`);
    expect(added.status).toBe(404);
    expect(added.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await added.text()).toBe("Not Found");
    const deleted = await fetch(`${prodUrl}/subresource-404/mw-delete-dest.png`, {
      headers: { "sec-fetch-dest": "image" },
    });
    expect(deleted.status).toBe(404);
    expect(await deleted.text()).toContain("404 - Page Not Found");
    // As in Next.js's 404 case, the status and content type win over a
    // middleware next() status and headers, for an unmatched path and a
    // `fallback: false` rejection; its other headers stay.
    for (const pathname of ["/subresource-404/mw-status.png", "/blog/mw-status-rejected"]) {
      const res = await fetch(`${prodUrl}${pathname}`, { headers: { "sec-fetch-dest": "image" } });
      expect(res.status, pathname).toBe(404);
      expect(res.headers.get("content-type"), pathname).toBe("text/plain; charset=utf-8");
      expect(res.headers.get("x-subresource-mw"), pathname).toBe("1");
      expect(await res.text()).toBe("Not Found");
    }

    // Next.js checks before its `_next/data` miss response, so a data miss
    // gets the same 404, while a fetch() of it keeps the JSON miss.
    const buildId = /"buildId":"([^"]+)"/.exec(await (await fetch(`${prodUrl}/about`)).text())?.[1];
    expect(buildId).toBeTruthy();
    const dataUrl = `${prodUrl}/_next/data/${buildId}/subresource-404/missing.json`;
    const dataMiss = await fetch(dataUrl, { headers: { "sec-fetch-dest": "image" } });
    expect(dataMiss.status).toBe(404);
    expect(dataMiss.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await dataMiss.text()).toBe("Not Found");
    const fetchedDataMiss = await fetch(dataUrl, { headers: { "sec-fetch-dest": "empty" } });
    // With middleware, Next.js's router-server.ts `invokeRender` answers the
    // miss with status 404 and `{}`.
    expect(fetchedDataMiss.status).toBe(404);
    expect(fetchedDataMiss.headers.get("content-type")).toContain("application/json");
    expect(await fetchedDataMiss.text()).toBe("{}");

    // Next.js routes a `fallback: false` rejection on (NoFallbackError) and
    // doesn't normalize a stale buildId's data URL (resolve-routes.ts), so
    // both reach the same 404 case.
    for (const pathname of ["/blog/nonexistent-post", "/_next/data/stale-build/about.json"]) {
      const res = await fetch(`${prodUrl}${pathname}`, { headers: { "sec-fetch-dest": "image" } });
      expect(res.status, pathname).toBe(404);
      expect(res.headers.get("content-type"), pathname).toBe("text/plain; charset=utf-8");
      expect(res.headers.get("cache-control"), pathname).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(await res.text()).toBe("Not Found");
    }
    const rejectedDocument = await fetch(`${prodUrl}/blog/nonexistent-post`, {
      headers: { "sec-fetch-dest": "document" },
    });
    expect(rejectedDocument.status).toBe(404);
    expect(await rejectedDocument.text()).toContain("404 - Page Not Found");
    const staleData = await fetch(`${prodUrl}/_next/data/stale-build/about.json`, {
      headers: { "sec-fetch-dest": "empty" },
    });
    expect(staleData.status).toBe(404);
    expect(staleData.headers.get("content-type")).toContain("application/json");

    // A matched route is not affected.
    const matched = await fetch(`${prodUrl}/about`, { headers: { "sec-fetch-dest": "image" } });
    expect(matched.status).toBe(200);
    expect(matched.headers.get("content-type")).toContain("text/html");
  });

  // Next.js base-server.ts: a direct /404 render outside a data request
  // answers a non-HTML `Sec-Fetch-Dest` GET/HEAD with the plain-text 404
  // (`isNonHtmlSecFetchDest()`), without rendering pages/404.
  it("returns a plain-text 404 for subresource requests to /404 in production", async () => {
    for (const dest of ["image", "font", "manifest"]) {
      for (const method of ["GET", "HEAD"]) {
        const res = await fetch(`${prodUrl}/404`, { method, headers: { "sec-fetch-dest": dest } });
        expect(res.status, `${method} ${dest}`).toBe(404);
        expect(res.headers.get("content-type"), `${method} ${dest}`).toBe(
          "text/plain; charset=utf-8",
        );
        expect(res.headers.get("cache-control"), `${method} ${dest}`).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
        expect(await res.text()).toBe(method === "GET" ? "Not Found" : "");
      }
    }

    // Documents, frames and fetch() requests still get the 404 page.
    for (const dest of ["document", "iframe", "empty"]) {
      const res = await fetch(`${prodUrl}/404`, { headers: { "sec-fetch-dest": dest } });
      expect(res.status, dest).toBe(404);
      expect(await res.text()).toContain("404 - Page Not Found");
    }

    // An RSC request is exempt, as in Next.js.
    const rsc = await fetch(`${prodUrl}/404`, { headers: { "sec-fetch-dest": "image", rsc: "1" } });
    expect(rsc.headers.get("content-type")).toContain("text/html");
    expect(await rsc.text()).toContain("404 - Page Not Found");
    // Next.js counts the request as RSC when it has `RSC: 1` before or after
    // middleware, so a request-header override that deletes or adds it still
    // renders the page.
    const rscOverride = await fetch(`${prodUrl}/subresource-404/mw-override-404`, {
      headers: { "sec-fetch-dest": "image", rsc: "1" },
    });
    expect(rscOverride.headers.get("content-type")).toContain("text/html");
    expect(await rscOverride.text()).toContain("404 - Page Not Found");
    const rscAdded = await fetch(`${prodUrl}/subresource-404/mw-add-rsc-404`, {
      headers: { "sec-fetch-dest": "image" },
    });
    expect(rscAdded.headers.get("content-type")).toContain("text/html");
    expect(await rscAdded.text()).toContain("404 - Page Not Found");

    // A getServerSideProps or getStaticProps notFound reaches the same check
    // through Next.js's render404(). The getServerSideProps headers stay,
    // under the plain-text 404's Content-Type and Cache-Control.
    const gsspNotFound = await fetch(`${prodUrl}/posts/missing`, {
      headers: { "sec-fetch-dest": "image" },
    });
    expect(gsspNotFound.status).toBe(404);
    expect(gsspNotFound.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(gsspNotFound.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(gsspNotFound.headers.get("set-cookie")).toContain("missing=two; Path=/");
    expect(gsspNotFound.headers.get("surrogate-control")).toBe("max-age=600s, delta=noop");
    expect(await gsspNotFound.text()).toBe("Not Found");
    const gspNotFound = await fetch(`${prodUrl}/subresource-404/gsp-not-found`, {
      headers: { "sec-fetch-dest": "image" },
    });
    expect(gspNotFound.status).toBe(404);
    expect(gspNotFound.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await gspNotFound.text()).toBe("Not Found");
    // A document request still gets the 404 page, from the stored notFound.
    const gspDocument = await fetch(`${prodUrl}/subresource-404/gsp-not-found`, {
      headers: { "sec-fetch-dest": "document" },
    });
    expect(gspDocument.status).toBe(404);
    expect(gspDocument.headers.has("x-vinext-pages-not-found-render")).toBe(false);
    expect(await gspDocument.text()).toContain("404 - Page Not Found");
    // An image request after the document request still gets the plain-text
    // 404, and a middleware rewrite's status and content type yield to it.
    const gspAfterDocument = await fetch(`${prodUrl}/subresource-404/gsp-not-found`, {
      headers: { "sec-fetch-dest": "image" },
    });
    expect(gspAfterDocument.status).toBe(404);
    expect(gspAfterDocument.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(gspAfterDocument.headers.has("x-vinext-pages-not-found-render")).toBe(false);
    expect(await gspAfterDocument.text()).toBe("Not Found");
    for (const rewritten of ["mw-rewrite-gsp-not-found.png", "mw-rewrite-gssp-not-found.png"]) {
      const response = await fetch(`${prodUrl}/subresource-404/${rewritten}`, {
        headers: { "sec-fetch-dest": "image" },
      });
      expect(response.status, rewritten).toBe(404);
      expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(response.headers.get("x-subresource-mw")).toBe("1");
      expect(response.headers.has("x-vinext-pages-not-found-render")).toBe(false);
      expect(await response.text()).toBe("Not Found");
      // Next.js sets the notFound 404 after middleware's status
      // (pages-handler.ts), so a document request gets 404 too.
      const document = await fetch(`${prodUrl}/subresource-404/${rewritten}`, {
        headers: { "sec-fetch-dest": "document" },
      });
      expect(document.status, rewritten).toBe(404);
      expect(await document.text()).toContain("404 - Page Not Found");
    }

    // A middleware rewrite to /404 gets it too, and its status and content
    // type yield to the 404's, as in Next.js; its other headers stay.
    const rewritten = await fetch(`${prodUrl}/subresource-404/mw-rewrite-404.png`, {
      headers: { "sec-fetch-dest": "image" },
    });
    expect(rewritten.status).toBe(404);
    expect(rewritten.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(rewritten.headers.get("x-subresource-mw")).toBe("1");
    expect(await rewritten.text()).toBe("Not Found");
  });

  // Next.js has no `.html` route aliases: `/about.html` is its own path.
  // Routing it as `/about` would bypass middleware gated on `/about`.
  it("routes .html request paths as written in production", async () => {
    const canonical = await fetch(`${prodUrl}/middleware-protected-data`);
    expect(canonical.status).toBe(403);

    const cases = [
      ["/middleware-protected-data.html", "only visible after middleware"],
      ["/middleware-protected-data.html?x=1", "only visible after middleware"],
      ["/index.html", "Hello, vinext!"],
      ["/api/hello.html", "Hello from API!"],
    ];
    for (const [pathname, body] of cases) {
      const response = await fetch(`${prodUrl}${pathname}`);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain(body);
    }

    // `.html` stays part of the path, so a dynamic route still receives it.
    const docs = await fetch(`${prodUrl}/docs/release/foo.html`);
    expect(docs.status).toBe(200);
    expect(await docs.text()).toMatch(/Path:\s*(<!--\s*-->)?\s*release\/foo\.html/);
  });

  // ── /_next/data JSON endpoint in production (issue #1330) ─────────
  // Ported from Next.js: test/e2e/middleware-general/test/index.test.ts
  // ("should trigger middleware for data requests", "should normalize data
  // requests into page requests").
  describe("/_next/data JSON endpoint", () => {
    // pages-basic's next.config.mjs pins the build id to "test-build-id".
    const BUILD_ID = "test-build-id";

    // Ported from Next.js: test/e2e/middleware-general/test/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-general/test/index.test.ts
    it("does not treat a normal URL as a data request from x-nextjs-data alone", async () => {
      const res = await fetch(`${prodUrl}/old-page`, {
        redirect: "manual",
        headers: { "x-nextjs-data": "1" },
      });
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toContain("/about");
      expect(res.headers.get("x-nextjs-redirect")).toBeNull();
    });

    it("adds x-nextjs-rewrite for a real data URL rewritten by middleware", async () => {
      const res = await fetch(`${prodUrl}/_next/data/${BUILD_ID}/rewritten.json`);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-nextjs-rewrite")).toBe("/ssr");
      expect(res.headers.get("x-middleware-rewrite")).toBeNull();
    });

    it("returns { pageProps } JSON for a getServerSideProps page", async () => {
      const res = await fetch(`${prodUrl}/_next/data/${BUILD_ID}/ssr.json`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      const json = (await res.json()) as { pageProps: { message: string } };
      expect(json.pageProps.message).toBe("Hello from getServerSideProps");
    });

    // Next.js gives getServerSideProps the real response and never resets
    // `res.statusCode` for a data request (pages-handler.ts
    // `sendRenderResult`), so the data response keeps the gSSP status and
    // each cookie, like the HTML response for the same page.
    it("keeps the getServerSideProps status and each cookie on the data response", async () => {
      const document = await fetch(`${prodUrl}/gssp-status-cookies`);
      expect(document.status).toBe(401);
      expect(document.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);

      const data = await fetch(`${prodUrl}/_next/data/${BUILD_ID}/gssp-status-cookies.json`);
      expect(data.status).toBe(401);
      expect(data.headers.get("content-type")).toContain("application/json");
      // Next.js decides the matched path before the page renders, so the
      // status getServerSideProps sets keeps it.
      expect(data.headers.get("x-nextjs-matched-path")).toBe("/gssp-status-cookies");
      expect(data.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
      // getServerSideProps sees it on `res`, as Next.js sets it in the route
      // module's `prepare`.
      await expect(data.json()).resolves.toMatchObject({
        pageProps: { gated: true, matchedPath: "/gssp-status-cookies" },
      });

      // A status that carries no body (204, 205, 304) can't be paired with the
      // JSON payload in a fetch Response. Node drops the body for it, so the
      // data response keeps the status and the cookies with an empty body.
      const noContent = await fetch(
        `${prodUrl}/_next/data/${BUILD_ID}/gssp-status-cookies.json?status=204`,
      );
      expect(noContent.status).toBe(204);
      expect(noContent.headers.get("content-type")).toContain("application/json");
      expect(noContent.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
      expect(await noContent.text()).toBe("");

      // Next.js ends a data redirect on the same res too, so the status
      // getServerSideProps set before returning `{ redirect }` is kept.
      const redirect = await fetch(
        `${prodUrl}/_next/data/${BUILD_ID}/gssp-status-cookies.json?redirect=1`,
      );
      expect(redirect.status).toBe(401);
      expect(redirect.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
      await expect(redirect.json()).resolves.toMatchObject({
        pageProps: { __N_REDIRECT: "/about", __N_REDIRECT_STATUS: 307 },
      });

      // Next.js serializes the props before it drops the payload, so props
      // JSON can't serialize still fail the request with no body to send.
      const unserializable = await fetch(
        `${prodUrl}/_next/data/${BUILD_ID}/gssp-status-cookies.json?status=204&bigint=1`,
      );
      expect(unserializable.status).toBe(500);
    });

    // Next.js's base-server.ts sets the matched path while the status is still
    // 200, before it gives a direct `/500` request its status, so its data URL
    // (answered with the HTML document) keeps it, as in dev.
    it("decides the matched path for the /500 and /404 data responses", async () => {
      const page = await fetch(`${prodUrl}/_next/data/${BUILD_ID}/500.json`);
      expect(page.status).toBe(500);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect(page.headers.get("x-nextjs-matched-path")).toBe("/500");

      // Next.js sets a direct `/404` request's status only when it is not a
      // data request (base-server.ts), so the `/404` data URL keeps it, as in dev.
      const notFoundPage = await fetch(`${prodUrl}/_next/data/${BUILD_ID}/404.json`);
      expect(notFoundPage.headers.get("x-nextjs-matched-path")).toBe("/404");
    });

    it("returns { pageProps } JSON for a getStaticProps page (bypasses HTML cache)", async () => {
      // /isr-test uses getStaticProps with revalidate. The data endpoint
      // must bypass the cached HTML body and surface pageProps as JSON —
      // mirrors Next.js' `isNextDataRequest` cache-bypass logic in
      // base-server.ts.
      const res = await fetch(`${prodUrl}/_next/data/${BUILD_ID}/isr-test.json`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      const json = (await res.json()) as { pageProps: Record<string, unknown> };
      expect(json).toHaveProperty("pageProps");
      expect(typeof json.pageProps).toBe("object");
    });

    it("normalizes the URL to /<page> BEFORE middleware runs", async () => {
      const res = await fetch(`${prodUrl}/_next/data/${BUILD_ID}/ssr.json`);
      expect(res.status).toBe(200);
      // The middleware fixture sets `x-mw-pathname` to whatever pathname it
      // observed. If `_next/data` is not normalized first, middleware sees
      // the raw `/_next/data/.../ssr.json` URL — which is the failure mode
      // tracked in issue #1330 and surfaced by `middleware-general` tests
      // in the deploy suite.
      expect(res.headers.get("x-mw-pathname")).toBe("/ssr");
      expect(res.headers.get("x-custom-middleware")).toBe("active");
    });

    it("does not expose middleware-protected props through encoded data paths", async () => {
      const canonical = await fetch(
        `${prodUrl}/_next/data/${BUILD_ID}/middleware-protected-data.json`,
      );
      expect(canonical.status).toBe(403);

      const paths = [
        `/%09_next/data/${BUILD_ID}/middleware-protected-data.json`,
        `/_ne%0Axt/data/${BUILD_ID}/middleware-protected-data.json`,
        `/_next/%0Ddata/${BUILD_ID}/middleware-protected-data.json`,
      ];
      for (const pathname of paths) {
        const response = await fetch(`${prodUrl}${pathname}`);
        expect(response.status).toBe(404);
        expect(await response.text()).not.toContain("only visible after middleware");
      }
    });

    it("preserves encoded URL controls in dynamic page parameters in production", async () => {
      const page = await fetch(`${prodUrl}/posts/foo%09`);
      expect(page.status).toBe(200);

      const data = await fetch(`${prodUrl}/_next/data/${BUILD_ID}/posts/foo%09.json`);
      expect(data.status).toBe(200);
      await expect(data.json()).resolves.toMatchObject({
        pageProps: { id: "foo\t" },
      });
    });

    it("returns the middleware data miss as a JSON 404 for an unknown page", async () => {
      const res = await fetch(`${prodUrl}/_next/data/${BUILD_ID}/totally-missing-page.json`);
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("x-nextjs-matched-path")).toBe("/totally-missing-page");
      expect(await res.json()).toEqual({});
    });

    // Removing `.json` from `...json` leaves a `..` segment, and the page URL
    // built from `/external-headers/..` resolves to `/`. The
    // `/external-headers/:path*` rule must not decorate the home page's data.
    // Next.js 16.2.7 never serves another page's props for these URLs.
    it("returns JSON 404 for a data URL whose page path strips to a dot segment", async () => {
      for (const page of [
        "external-headers/...json",
        "external-headers/..json",
        "external-headers/%2E%2e.json",
        "external-headers/.%2e.json",
        "...json",
      ]) {
        const res = await fetch(`${prodUrl}/_next/data/${BUILD_ID}/${page}`);
        expect(res.status, page).toBe(404);
        expect(res.headers.get("x-config-header"), page).toBeNull();
        expect(await res.json(), page).toEqual({});
      }

      // `....json` strips to the ordinary segment `...`.
      const dotted = await fetch(`${prodUrl}/_next/data/${BUILD_ID}/posts/....json`);
      expect(dotted.status).toBe(200);
      await expect(dotted.json()).resolves.toMatchObject({ pageProps: { id: "..." } });

      // A double-encoded dot is an ordinary character in the param value.
      const encoded = await fetch(`${prodUrl}/_next/data/${BUILD_ID}/posts/%252e%252e.json`);
      expect(encoded.status).toBe(200);
      await expect(encoded.json()).resolves.toMatchObject({ pageProps: { id: "%2e%2e" } });
    });

    it("returns JSON 404 for a stale buildId", async () => {
      const res = await fetch(`${prodUrl}/_next/data/wrong-build-id/ssr.json`);
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({});
    });

    // Next.js pages-handler.ts gives every getServerSideProps exit
    // `revalidate: 0` before it answers the redirect or notFound, so a shared
    // cache never stores the per-request result.
    it("sends the getServerSideProps Cache-Control default on redirect and notFound exits", async () => {
      const document = await fetch(`${prodUrl}/gssp-redirect`, { redirect: "manual" });
      expect(document.status).toBe(307);
      expect(document.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );

      const data = await fetch(`${prodUrl}/_next/data/${BUILD_ID}/gssp-redirect.json`);
      expect(data.status).toBe(200);
      expect(data.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );

      const notFoundData = await fetch(
        `${prodUrl}/_next/data/${BUILD_ID}/gssp-not-found.json?hiding=true`,
      );
      expect(notFoundData.status).toBe(404);
      expect(notFoundData.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );

      const notFoundDocument = await fetch(`${prodUrl}/gssp-not-found?hiding=true`);
      expect(notFoundDocument.status).toBe(404);
      expect(notFoundDocument.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
    });

    it("keeps a getServerSideProps Cache-Control on redirects", async () => {
      const document = await fetch(`${prodUrl}/gssp-redirect-cache-control`, {
        redirect: "manual",
      });
      expect(document.status).toBe(308);
      expect(document.headers.get("cache-control")).toBe("public, s-maxage=60");

      const data = await fetch(
        `${prodUrl}/_next/data/${BUILD_ID}/gssp-redirect-cache-control.json`,
      );
      expect(data.status).toBe(200);
      expect(data.headers.get("cache-control")).toBe("public, s-maxage=60");
    });

    it.each(["empty", "zero"])(
      "treats a falsy getServerSideProps Cache-Control (%s) as unset on redirects",
      async (value) => {
        const document = await fetch(`${prodUrl}/gssp-redirect-cache-control?value=${value}`, {
          redirect: "manual",
        });
        expect(document.status).toBe(308);
        expect(document.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );

        const data = await fetch(
          `${prodUrl}/_next/data/${BUILD_ID}/gssp-redirect-cache-control.json?value=${value}`,
        );
        expect(data.status).toBe(200);
        expect(data.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
      },
    );

    // Next.js applies middleware and next.config headers to the response
    // before the page runs, so its `revalidate: 0` default only fills a
    // missing Cache-Control.
    it.each(["mw-cache-control", "config-cache-control"])(
      "keeps a %s Cache-Control on getServerSideProps redirect and notFound exits",
      async (param) => {
        const document = await fetch(`${prodUrl}/gssp-redirect?${param}=1`, {
          redirect: "manual",
        });
        expect(document.status).toBe(307);
        expect(document.headers.get("cache-control")).toBe("public, max-age=60");

        const data = await fetch(`${prodUrl}/_next/data/${BUILD_ID}/gssp-redirect.json?${param}=1`);
        expect(data.status).toBe(200);
        expect(data.headers.get("cache-control")).toBe("public, max-age=60");

        const notFoundData = await fetch(
          `${prodUrl}/_next/data/${BUILD_ID}/gssp-not-found.json?hiding=true&${param}=1`,
        );
        expect(notFoundData.status).toBe(404);
        expect(notFoundData.headers.get("cache-control")).toBe("public, max-age=60");

        const notFoundDocument = await fetch(`${prodUrl}/gssp-not-found?hiding=true&${param}=1`);
        expect(notFoundDocument.status).toBe(404);
        expect(notFoundDocument.headers.get("cache-control")).toBe("public, max-age=60");

        // The handler's own Cache-Control still wins over the seeded one.
        for (const pathname of [`/_next/data/${BUILD_ID}/gssp-not-found.json`, "/gssp-not-found"]) {
          const ownNotFound = await fetch(
            `${prodUrl}${pathname}?hiding=true&own-cache-control=1&${param}=1`,
          );
          expect(ownNotFound.status).toBe(404);
          expect(ownNotFound.headers.get("cache-control")).toBe("s-maxage=5");
        }
      },
    );
  });
});

describe("Pages _document renderPage enhancers", () => {
  let fixtureRoot: string;
  let devServer: ViteDevServer;
  let devUrl: string;
  let prodServer: import("node:http").Server;
  let prodUrl: string;
  let outDir: string;

  const enhancerCases = [
    ["withEnhancer=true", ["render-page-enhance-component"]],
    ["withEnhanceComponent=true", ["render-page-enhance-component"]],
    ["withEnhanceApp=true", ["render-page-enhance-app"]],
    [
      "withEnhanceComponent=true&withEnhanceApp=true",
      ["render-page-enhance-component", "render-page-enhance-app"],
    ],
  ] as const;

  function expectErrorDocument(
    html: string,
    expectedMessage: string | RegExp,
    expectedQueryKey: string,
  ): void {
    expect(html).toContain('id="error-page"');
    if (typeof expectedMessage === "string") {
      expect(html).toContain(`id="error-message">${expectedMessage}`);
    } else {
      expect(html).toMatch(expectedMessage);
    }
    expect(html).toContain(`id="document-error-context">/_error|${expectedQueryKey}|`);
    expect(html.match(/id="document-error-enhancer"/g)).toHaveLength(1);
    expect(html.match(/data-error-document-style/g)).toHaveLength(1);
    expect(html).toContain(".error-document{color:red}");
    expect(html).toContain('id="error-render-count">1');
    expect(html).not.toContain('id="page-content"');
  }

  function expectFragmentsInOrder(html: string, fragments: string[], mode?: string): void {
    let previousIndex = -1;
    for (const fragment of fragments) {
      const index = html.indexOf(fragment);
      expect(
        index,
        `${mode ? `${mode}: ` : ""}missing or out-of-order fragment: ${fragment}`,
      ).toBeGreaterThan(previousIndex);
      previousIndex = index;
    }
  }

  beforeAll(async () => {
    fixtureRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-document-enhancers-"));
    outDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-document-enhancers-out-"));
    await fsp.symlink(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(fixtureRoot, "node_modules"),
      "junction",
    );
    await fsp.symlink(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(outDir, "node_modules"),
      "junction",
    );
    await fsp.mkdir(path.join(fixtureRoot, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(fixtureRoot, "package.json"),
      JSON.stringify({ private: true, dependencies: { next: "*", react: "*", "react-dom": "*" } }),
    );
    await fsp.writeFile(
      path.join(fixtureRoot, "next.config.mjs"),
      `export default { experimental: { clientTraceMetadata: ["x-vinext-trace"] } };\n`,
    );
    await fsp.writeFile(
      path.join(fixtureRoot, "pages", "_app.tsx"),
      `export default function App({ Component, pageProps }: any) {
  return <main id="app-shell"><Component {...pageProps} /></main>;
}
`,
    );
    await fsp.writeFile(
      path.join(fixtureRoot, "render-counts.ts"),
      `export const renderCounts = { enhancer: 0, page: 0, error: 0 };
`,
    );
    await fsp.writeFile(
      path.join(fixtureRoot, "pages", "index.tsx"),
      `import Head from "next/head";
import { renderCounts } from "../render-counts";
export function getServerSideProps({ query }: any) {
  renderCounts.enhancer = 0;
  renderCounts.page = 0;
  renderCounts.error = 0;
  return {
    props: {
      markerScript: query.markerScript === "true",
      throwPage: query.throwPage === "true",
    },
  };
}
export default function Page({ markerScript, throwPage }: { markerScript: boolean; throwPage: boolean }) {
  if (throwPage) {
    renderCounts.page += 1;
    throw new Error("page render failed");
  }
  return <><Head><meta name="page-head" content="1" />{markerScript ? <script id="head-marker-content" dangerouslySetInnerHTML={{ __html: 'window.__VINEXT_HEAD_MARKER__ = "<!--VINEXT_SSR_HEAD_END-->";' }} /> : null}</Head><p id="page-content">PAGE</p></>;
}
`,
    );
    await fsp.writeFile(
      path.join(fixtureRoot, "pages", "static.tsx"),
      `export default function StaticPage() {
  return <p id="static-page-content">STATIC</p>;
}
`,
    );
    await fsp.writeFile(
      path.join(fixtureRoot, "pages", "static-gsp.tsx"),
      `export function getStaticProps() {
  return { props: {} };
}
export default function StaticGspPage() {
  return <p id="static-gsp-page-content">STATIC GSP</p>;
}
`,
    );
    await fsp.writeFile(
      path.join(fixtureRoot, "pages", "_error.tsx"),
      `import { renderCounts } from "../render-counts";
function ErrorPage({ message }: { message: string }) {
  renderCounts.error += 1;
  return (
    <div id="error-page">
      <p id="error-message">{message}</p>
      <p id="enhancer-render-count">{renderCounts.enhancer}</p>
      <p id="page-render-count">{renderCounts.page}</p>
      <p id="error-render-count">{renderCounts.error}</p>
    </div>
  );
}
ErrorPage.getInitialProps = ({ err }: any) => ({
  message: err instanceof Error ? err.message : String(err),
});
export default ErrorPage;
`,
    );
    await fsp.writeFile(
      path.join(fixtureRoot, "pages", "_document.tsx"),
      `import Document, { Html, Head, Main, NextScript } from "next/document";
import { renderCounts } from "../render-counts";
export default class CustomDocument extends Document {
  static async getInitialProps(ctx: any) {
    const enhanceComponent = (Component: any) => (props: any) => (
      <div><span id="render-page-enhance-component">RENDERED</span><Component {...props} /></div>
    );
    const enhanceApp = (App: any) => (props: any) => (
      <div><span id="render-page-enhance-app">RENDERED</span><App {...props} /></div>
    );
    const throwEnhancer = (_Component: any) => {
      renderCounts.enhancer += 1;
      throw new Error("enhancer render failed");
    };
    const ThrowingStyle = () => {
      throw new Error("style serialization failed");
    };
    const enhanceErrorComponent = (Component: any) => (props: any) => (
      <div id="document-error-enhancer"><Component {...props} /></div>
    );
    let options;
    if (ctx.pathname !== "/_error" && ctx.query?.throwEnhancer) {
      options = throwEnhancer;
    } else if (ctx.query?.withEnhancer) {
      options = enhanceComponent;
    } else if (ctx.query?.withEnhanceComponent || ctx.query?.withEnhanceApp) {
      options = {
        enhanceComponent: ctx.query.withEnhanceComponent ? enhanceComponent : undefined,
        enhanceApp: ctx.query.withEnhanceApp ? enhanceApp : undefined,
      };
    }
    const documentCookie = ctx.req?.cookies?.theme ?? "missing";
    const documentRequestContext = [
      ctx.req?.url ?? "missing-url",
      documentCookie,
      ctx.res ? "has-res" : "missing-res",
    ].join("|");
    if (ctx.query?.documentHeader) {
      ctx.res?.setHeader("x-document-cookie", documentCookie);
    }
    if (ctx.query?.documentStatus && ctx.res) {
      ctx.res.statusCode = 202;
    }
    if (ctx.query?.documentEnd && ctx.res) {
      ctx.res.statusCode = 203;
      ctx.res.setHeader("x-document-ended", "yes");
      ctx.res.end("DOCUMENT ENDED");
      return {
        html: '<article id="should-not-render">SHOULD NOT RENDER</article>',
        documentProp: "DOCUMENT",
        documentErrorContext: "",
        documentRequestContext,
      };
    }
    if (ctx.pathname !== "/_error" && ctx.query?.invalidDocumentHtml) return { html: null };
    if (ctx.query?.manualDocumentHtml) {
      return {
        html: '<article id="manual-document-html">MANUAL</article>',
        styles: <style data-manual-document-style>{".manual{color:blue}"}</style>,
        documentProp: "DOCUMENT",
        documentErrorContext: "",
        documentRequestContext,
      };
    }
    const originalRenderPage = ctx.renderPage;
    ctx.renderPage = () =>
      originalRenderPage(
        ctx.pathname === "/_error" ? { enhanceComponent: enhanceErrorComponent } : options,
      );
    const initialProps = await Document.getInitialProps(ctx);
    return {
      ...initialProps,
      styles:
        ctx.pathname === "/_error"
          ? <style data-error-document-style>{".error-document{color:red}"}</style>
          : ctx.query?.throwStyles
            ? <ThrowingStyle />
            : initialProps.styles,
      documentProp: "DOCUMENT",
      documentRequestContext,
      documentErrorContext:
        ctx.pathname === "/_error"
          ? [ctx.pathname, Object.keys(ctx.query ?? {})[0] ?? "", ctx.err?.message ?? ""].join("|")
          : "",
    };
  }
  render() {
    return (
      <Html><Head><meta name="document-child" content="1" /></Head><body><p id="document-prop">{(this.props as any).documentProp}</p><p id="document-request-context">{(this.props as any).documentRequestContext}</p><p id="document-error-context">{(this.props as any).documentErrorContext}</p><Main /><NextScript /></body></Html>
    );
  }
}
`,
    );

    const dev = await startFixtureServer(fixtureRoot);
    devServer = dev.server;
    devUrl = dev.baseUrl;

    await buildPagesFixtureToOutDir(fixtureRoot, outDir);
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    prodServer = unwrapStartedProdServer(
      await startProdServer({ port: 0, host: "127.0.0.1", outDir }),
    );
    const address = prodServer.address() as { port: number };
    prodUrl = `http://127.0.0.1:${address.port}`;
  }, 120000);

  afterAll(async () => {
    await devServer?.close();
    if (prodServer) await new Promise<void>((resolve) => prodServer.close(() => resolve()));
    if (fixtureRoot) fs.rmSync(fixtureRoot, { recursive: true, force: true });
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  // Ported from Next.js: test/e2e/app-document/rendering.test.ts
  // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-document/rendering.test.ts
  it.each(["dev", "prod"] as const)("applies all renderPage enhancer forms in %s", async (mode) => {
    const url = mode === "dev" ? devUrl : prodUrl;
    for (const [query, expectedIds] of enhancerCases) {
      const response = await fetch(`${url}/?${query}`);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain('id="document-prop">DOCUMENT');
      expect(html).toContain('id="page-content">PAGE');
      expect(html.match(/id="page-content"/g)).toHaveLength(1);
      expectFragmentsInOrder(html, ['name="page-head"', 'name="document-child"'], mode);
      for (const id of expectedIds) {
        expect(html).toContain(`id="${id}">RENDERED`);
        expect(html.match(new RegExp(`id="${id}"`, "g"))).toHaveLength(1);
      }
    }
  });

  it("places client trace metadata after custom Document children in dev and prod", async () => {
    // Next.js renders trace metadata after custom Document children and generated
    // assets: packages/next/src/pages/_document.tsx.
    // Coverage adapted from Next.js:
    // test/e2e/opentelemetry/client-trace-metadata/client-trace-metadata.test.ts
    const apiSymbol = Symbol.for("opentelemetry.js.api.1");
    const spanSymbol = Symbol.for("OpenTelemetry Context Key SPAN");
    const registry = globalThis as Record<symbol, unknown>;
    const originalApi = registry[apiSymbol];
    const activeContext = {
      getValue(key: symbol) {
        return key === spanSymbol ? true : undefined;
      },
      setValue() {
        return this;
      },
    };
    registry[apiSymbol] = {
      context: {
        active: () => activeContext,
        with<T>(_context: unknown, fn: () => T): T {
          return fn();
        },
      },
      propagation: {
        inject(
          _context: unknown,
          carrier: Array<{ key: string; value: string }>,
          setter: {
            set(carrier: Array<{ key: string; value: string }>, key: string, value: string): void;
          },
        ) {
          setter.set(carrier, "x-vinext-trace", "trace-value");
        },
      },
    };

    try {
      for (const [mode, url] of [
        ["dev", devUrl],
        ["prod", prodUrl],
      ] as const) {
        for (const [pathname, status, fragments] of [
          ["/", 200, ['name="page-head"', 'name="document-child"', 'name="x-vinext-trace"']],
          ["/?throwPage=true", 500, ['name="document-child"', 'name="x-vinext-trace"']],
        ] as const) {
          const response = await fetch(`${url}${pathname}`);
          expect(response.status, `${mode} ${pathname}`).toBe(status);
          const html = await response.text();
          const headContents = html.match(/<head[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? "";
          expect(headContents.match(/name="x-vinext-trace"/g), `${mode} ${pathname}`).toHaveLength(
            1,
          );
          expectFragmentsInOrder(headContents, [...fragments], `${mode} ${pathname}`);
        }
      }

      // The dev error renderer also has a manual default-Document branch.
      // Temporarily remove the custom Document so this distinct path cannot
      // silently omit the same trace metadata.
      const documentPath = path.join(fixtureRoot, "pages", "_document.tsx");
      const documentBackupPath = path.join(fixtureRoot, "_document.tsx.backup");
      await fsp.rename(documentPath, documentBackupPath);
      try {
        const response = await fetch(`${devUrl}/?throwPage=true`);
        expect(response.status).toBe(500);
        const html = await response.text();
        const headContents = html.match(/<head[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? "";
        expect(headContents.match(/name="x-vinext-trace"/g)).toHaveLength(1);
        expectFragmentsInOrder(headContents, ['name="viewport"', 'name="x-vinext-trace"']);
      } finally {
        await fsp.rename(documentBackupPath, documentPath);
      }
    } finally {
      if (originalApi === undefined) {
        delete registry[apiSymbol];
      } else {
        registry[apiSymbol] = originalApi;
      }
    }
  });

  it("preserves inline Head content containing the old fixed dev marker", async () => {
    const response = await fetch(`${devUrl}/?markerScript=true`);
    expect(response.status).toBe(200);
    const html = await response.text();
    const headContents = html.match(/<head[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? "";
    expect(headContents).toContain('window.__VINEXT_HEAD_MARKER__ = "<!--VINEXT_SSR_HEAD_END-->";');
    expect(headContents.match(/id="head-marker-content"/g)).toHaveLength(1);
    expectFragmentsInOrder(headContents, ['id="head-marker-content"', 'name="document-child"']);
  });

  it("keeps collected head tags when a dev HTML transform drops the Head marker", async () => {
    const transform = devServer.transformIndexHtml.bind(devServer);
    const transformSpy = vi
      .spyOn(devServer, "transformIndexHtml")
      .mockImplementation(async (...args) =>
        (await transform(...args)).replace(/ data-vinext-head-open="[^"]*"/, ""),
      );
    try {
      const response = await fetch(`${devUrl}/`);
      expect(response.status).toBe(200);
      const html = await response.text();
      const headContents = html.match(/<head[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? "";
      expect(headContents).toContain('name="page-head"');
      expect(html).not.toContain("VINEXT_SSR_HEAD");
    } finally {
      transformSpy.mockRestore();
    }
  });

  it.each(["dev", "prod"] as const)(
    "uses direct document html and styles without rendering the page in %s",
    async (mode) => {
      const url = mode === "dev" ? devUrl : prodUrl;
      const response = await fetch(`${url}/?manualDocumentHtml=true`);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain('id="manual-document-html">MANUAL');
      expect(html).toContain("data-manual-document-style");
      expect(html).toContain(".manual{color:blue}");
      expectFragmentsInOrder(html, ['name="document-child"', "data-manual-document-style"], mode);
      expect(html).not.toContain('id="page-content"');
      expect(html).not.toContain('id="app-shell"');
    },
  );

  it("does not watch the filesystem root for a root URL with a query in dev", async () => {
    // Vite 8.3.3 maps transformIndexHtml("/?q") onto the project root and then
    // watches `/` for each inline <style> proxy module, crawling the whole disk.
    const watcher = devServer.watcher;
    const add = watcher.add.bind(watcher);
    const watchedPaths: unknown[] = [];
    const addSpy = vi.spyOn(watcher, "add").mockImplementation((paths) => {
      watchedPaths.push(paths);
      return paths === "/" ? watcher : add(paths);
    });
    try {
      const response = await fetch(`${devUrl}/?manualDocumentHtml=true`);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("data-manual-document-style");
    } finally {
      addSpy.mockRestore();
    }
    expect(watchedPaths).not.toContain("/");
  });

  it.each(["dev", "prod"] as const)(
    // Next.js builds a base context with req/res and passes `{ ...ctx, renderPage }`
    // to `_document.getInitialProps` in packages/next/src/server/render.tsx.
    "passes req/res into _document.getInitialProps in %s",
    async (mode) => {
      const url = mode === "dev" ? devUrl : prodUrl;
      const response = await fetch(`${url}/?documentHeader=true&documentStatus=true`, {
        headers: {
          Cookie: "theme=dark",
        },
      });
      expect(response.status).toBe(202);
      expect(response.headers.get("x-document-cookie")).toBe("dark");
      const html = await response.text();
      expect(html).toContain(
        'id="document-request-context">/?documentHeader=true&amp;documentStatus=true|dark|has-res',
      );
      expect(html).toContain('id="page-content">PAGE');
    },
  );

  it.each(["dev", "prod"] as const)(
    "passes req/res into _document.getInitialProps for getStaticProps pages in %s",
    async (mode) => {
      const url = mode === "dev" ? devUrl : prodUrl;
      const response = await fetch(`${url}/static-gsp?documentHeader=true&documentStatus=true`, {
        headers: {
          Cookie: "theme=dark",
        },
      });
      // Next.js gives getStaticProps renders a params-only query, including
      // the Document context. req/res still carry the original request.
      expect(response.status).toBe(200);
      expect(response.headers.get("x-document-cookie")).toBeNull();
      const html = await response.text();
      expect(html).toContain(
        'id="document-request-context">/static-gsp?documentHeader=true&amp;documentStatus=true|dark|has-res',
      );
      expect(html).toContain('id="static-gsp-page-content">STATIC GSP');
    },
  );

  it.each(["dev", "prod"] as const)(
    "honors _document.getInitialProps responses that end early in %s",
    async (mode) => {
      const url = mode === "dev" ? devUrl : prodUrl;
      const response = await fetch(`${url}/?documentEnd=true`);
      expect(response.status).toBe(203);
      expect(response.headers.get("x-document-ended")).toBe("yes");
      expect(await response.text()).toBe("DOCUMENT ENDED");
    },
  );

  it.each(["dev", "prod"] as const)(
    "omits req/res from _document.getInitialProps for auto-export pages in %s",
    async (mode) => {
      const url = mode === "dev" ? devUrl : prodUrl;
      const response = await fetch(`${url}/static?documentHeader=true&documentStatus=true`, {
        headers: {
          Cookie: "theme=dark",
        },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("x-document-cookie")).toBeNull();
      const html = await response.text();
      expect(html).toContain('id="document-request-context">missing-url|missing|missing-res');
      expect(html).toContain('id="static-page-content">STATIC');
    },
  );

  it.each(["dev", "prod"] as const)(
    "routes throwing renderPage enhancers through the error page once in %s",
    async (mode) => {
      const url = mode === "dev" ? devUrl : prodUrl;
      const response = await fetch(`${url}/?throwEnhancer=true`);
      expect(response.status).toBe(500);
      const html = await response.text();
      expectErrorDocument(html, "enhancer render failed", "throwEnhancer");
      expect(html).toContain('id="enhancer-render-count">1');
      expect(html).toContain('id="page-render-count">0');
    },
  );

  it.each(["dev", "prod"] as const)(
    "routes throwing page renders through the error page once in %s",
    async (mode) => {
      const url = mode === "dev" ? devUrl : prodUrl;
      const response = await fetch(`${url}/?throwPage=true`);
      expect(response.status).toBe(500);
      const html = await response.text();
      expectErrorDocument(html, "page render failed", "throwPage");
      expect(html).toContain('id="enhancer-render-count">0');
    },
  );

  it.each(["dev", "prod"] as const)(
    "routes invalid document html through the error page in %s",
    async (mode) => {
      const url = mode === "dev" ? devUrl : prodUrl;
      const response = await fetch(`${url}/?invalidDocumentHtml=true`);
      expect(response.status).toBe(500);
      const html = await response.text();
      expectErrorDocument(
        html,
        /id="error-message">(?:&quot;|").+?\.getInitialProps\(\)(?:&quot;|") should resolve to an object with a (?:&quot;|")html(?:&quot;|") prop set with a valid html string/,
        "invalidDocumentHtml",
      );
    },
  );

  it.each(["dev", "prod"] as const)(
    "routes document style serialization failures through the error page in %s",
    async (mode) => {
      const url = mode === "dev" ? devUrl : prodUrl;
      const response = await fetch(`${url}/?throwStyles=true`);
      expect(response.status).toBe(500);
      const html = await response.text();
      expectErrorDocument(html, "style serialization failed", "throwStyles");
    },
  );
});

describe("Production Pages Router SSR streaming", () => {
  let outDir: string;
  let prodServer: import("node:http").Server;
  let prodUrl: string;

  async function withFreshStreamingProdServer<T>(
    run: (freshProdUrl: string) => Promise<T>,
  ): Promise<T> {
    const freshOutDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-streaming-fresh-"));
    let freshServer: import("node:http").Server | undefined;

    try {
      await fsp.symlink(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(freshOutDir, "node_modules"),
        "junction",
      );
      await buildPagesFixtureToOutDir(FIXTURE_DIR, freshOutDir);

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      freshServer = unwrapStartedProdServer(
        await startProdServer({
          port: 0,
          host: "127.0.0.1",
          outDir: freshOutDir,
        }),
      );
      const addr = freshServer.address() as { port: number };
      return await run(`http://127.0.0.1:${addr.port}`);
    } finally {
      const serverToClose = freshServer;
      if (serverToClose) {
        await new Promise<void>((resolve) => serverToClose.close(() => resolve()));
      }
      fs.rmSync(freshOutDir, { recursive: true, force: true });
    }
  }

  beforeAll(async () => {
    outDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-streaming-prod-"));
    await fsp.symlink(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(outDir, "node_modules"),
      "junction",
    );
    await buildPagesFixtureToOutDir(FIXTURE_DIR, outDir);

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    prodServer = unwrapStartedProdServer(
      await startProdServer({
        port: 0,
        host: "127.0.0.1",
        outDir,
      }),
    );
    const addr = prodServer.address() as { port: number };
    prodUrl = `http://127.0.0.1:${addr.port}`;
  }, 60000);

  afterAll(async () => {
    if (prodServer) {
      await new Promise<void>((resolve) => prodServer.close(() => resolve()));
    }
    if (outDir) {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("streams Pages SSR responses incrementally in production with br compression", async () => {
    // Parity target: Next.js streams Node responses via sendResponse() ->
    // pipeToNodeResponse() instead of buffering the full HTML first, while
    // still leaving compression enabled under next start.
    // https://raw.githubusercontent.com/vercel/next.js/canary/packages/next/src/server/send-response.ts
    // https://raw.githubusercontent.com/vercel/next.js/canary/packages/next/src/server/pipe-readable.ts
    const response = await captureStreamedResponse(`${prodUrl}/streaming-ssr`, {
      headers: { "accept-encoding": "br" },
    });
    const partialHtml = response.snapshot.toString("utf8");
    const finalHtml = response.body.toString("utf8");
    const contentType = response.headers["content-type"];
    const contentEncoding = response.headers["content-encoding"];
    const middlewareHeader = response.headers["x-custom-middleware"];
    const transferEncoding = response.headers["transfer-encoding"];

    expect(response.statusCode).toBe(200);
    expect(String(contentType)).toContain("text/html");
    expect(String(contentEncoding)).toBe("br");
    expect(String(middlewareHeader)).toBe("active");
    expect(response.headers["content-length"]).toBeUndefined();
    expect(String(transferEncoding)).toBe("chunked");
    expect(response.firstChunkMs).toBeGreaterThanOrEqual(0);
    // The fixture holds its Suspense boundary for 600ms after render starts.
    // Measure the shell against the response end rather than the request
    // start, since a cold first request spends time loading modules before
    // rendering begins. A buffering compressor would deliver both together.
    expect(response.endMs - response.firstChunkMs).toBeGreaterThanOrEqual(200);
    expect(response.endMs).toBeGreaterThanOrEqual(400);
    expect(response.rawBody.byteLength).toBeGreaterThan(0);
    expect(response.rawSnapshot.byteLength).toBeGreaterThan(0);

    expect(partialHtml).toContain("Streaming SSR Test");
    expect(partialHtml).toContain("Loading delayed chunk...");
    expect(partialHtml).not.toContain("Delayed stream content loaded");

    expect(finalHtml).toContain("Streaming SSR Test");
    expect(finalHtml).toContain("Delayed stream content loaded");
    expect(finalHtml).toContain("__NEXT_DATA__");
  });

  it("streams Pages SSR responses incrementally in production with gzip compression", async () => {
    const response = await withFreshStreamingProdServer((freshProdUrl) =>
      captureStreamedResponse(`${freshProdUrl}/streaming-ssr`, {
        headers: { "accept-encoding": "gzip" },
      }),
    );
    const partialHtml = response.snapshot.toString("utf8");
    const finalHtml = response.body.toString("utf8");

    expect(response.statusCode).toBe(200);
    expect(String(response.headers["content-encoding"])).toBe("gzip");
    expect(response.headers["content-length"]).toBeUndefined();
    expect(String(response.headers["transfer-encoding"])).toBe("chunked");
    expect(response.firstChunkMs).toBeGreaterThanOrEqual(0);
    expect(response.endMs - response.firstChunkMs).toBeGreaterThanOrEqual(200);
    expect(response.endMs).toBeGreaterThanOrEqual(400);
    expect(partialHtml).toContain("Loading delayed chunk...");
    expect(partialHtml).not.toContain("Delayed stream content loaded");
    expect(finalHtml).toContain("Delayed stream content loaded");
  });

  it("preserves streamed SSR bodies when middleware rewrites are merged into the response", async () => {
    const res = await fetch(`${prodUrl}/streaming-ssr`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-custom-middleware")).toBe("active");

    const html = await res.text();
    expect(html).toContain("Delayed stream content loaded");
  });

  it("serves streamed Pages SSR HEAD requests as headers-only responses in production", async () => {
    const startedAt = Date.now();
    const res = await fetch(`${prodUrl}/streaming-ssr`, {
      method: "HEAD",
      headers: { "accept-encoding": "br" },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-custom-middleware")).toBe("active");
    expect(res.headers.get("content-length")).toBeNull();
    expect(await res.text()).toBe("");
    expect(Date.now() - startedAt).toBeLessThan(400);
  });

  it("serves bot-buffered Pages SSR HEAD requests as headers-only responses in production", async () => {
    // Crawlers get the *buffered* (non-streamed) HTML path, which routes through
    // sendCompressed rather than sendWebResponse. Regression for #1980: HEAD must
    // return the status + headers with an empty body (RFC 9110), like the
    // streamed path already does.
    const userAgent = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";

    // Sanity anchor: a bot GET buffers the full HTML and returns a body. The
    // ETag is set only on the buffered bot path, so its presence confirms we
    // exercised sendCompressed and not the streamed sender.
    const getRes = await fetch(`${prodUrl}/streaming-ssr`, {
      method: "GET",
      headers: { "user-agent": userAgent },
    });
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type") ?? "").toContain("text/html");
    expect(getRes.headers.get("etag")).toBeTruthy();
    expect((await getRes.text()).length).toBeGreaterThan(0);

    // The equivalent HEAD returns the same status + headers but no body.
    const headRes = await fetch(`${prodUrl}/streaming-ssr`, {
      method: "HEAD",
      headers: { "user-agent": userAgent, "accept-encoding": "br" },
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type") ?? "").toContain("text/html");
    expect(headRes.headers.get("etag")).toBeTruthy();
    expect(await headRes.text()).toBe("");
  });

  it("returns headers-only for HEAD on Pages API routes", async () => {
    // The HEAD guard in sendCompressed is unconditional, and Node also drops
    // HEAD response bodies at the socket level — so an API-route HEAD returns the
    // status + headers with an empty body, the same as the HTML render path.
    const res = await fetch(`${prodUrl}/api/hello`, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
  });

  it("strips stale content-length from streamed Pages SSR responses when gSSP sets one", async () => {
    // Parity target: Next.js only sets Content-Length for unchunked render
    // payloads; streamed HTML is sent without one.
    // https://raw.githubusercontent.com/vercel/next.js/canary/packages/next/src/server/send-payload.ts
    const response = await captureStreamedResponse(`${prodUrl}/streaming-gssp-content-length`, {
      headers: { "accept-encoding": "br" },
    });
    const partialHtml = response.snapshot.toString("utf8");
    const finalHtml = response.body.toString("utf8");

    expect(response.statusCode).toBe(200);
    expect(String(response.headers["content-encoding"])).toBe("br");
    expect(response.headers["content-length"]).toBeUndefined();
    expect(String(response.headers["transfer-encoding"])).toBe("chunked");
    expect(response.firstChunkMs).toBeGreaterThanOrEqual(0);
    expect(response.endMs - response.firstChunkMs).toBeGreaterThanOrEqual(200);
    expect(partialHtml).toContain("Loading delayed gSSP chunk...");
    expect(partialHtml).not.toContain("Delayed gSSP stream content loaded");
    expect(finalHtml).toContain("Streaming gSSP Content-Length Test");
    expect(finalHtml).toContain("Delayed gSSP stream content loaded");
  });

  it("strips middleware-provided content-length when rewriting to a streamed Pages SSR response", async () => {
    // Parity target: Next.js route resolution explicitly skips forwarding
    // middleware content-length headers.
    // https://raw.githubusercontent.com/vercel/next.js/canary/packages/next/src/server/lib/router-utils/resolve-routes.ts
    const response = await withFreshStreamingProdServer((freshProdUrl) =>
      captureStreamedResponse(`${freshProdUrl}/middleware-bad-content-length`, {
        headers: { "accept-encoding": "br" },
      }),
    );
    const partialHtml = response.snapshot.toString("utf8");
    const finalHtml = response.body.toString("utf8");

    expect(response.statusCode).toBe(200);
    expect(String(response.headers["content-encoding"])).toBe("br");
    expect(response.headers["content-length"]).toBeUndefined();
    expect(String(response.headers["transfer-encoding"])).toBe("chunked");
    expect(partialHtml).toContain("Loading delayed chunk...");
    expect(partialHtml).not.toContain("Delayed stream content loaded");
    expect(finalHtml).toContain("Streaming SSR Test");
    expect(finalHtml).toContain("Delayed stream content loaded");
  });
});

describe("Production server next.config.js features (Pages Router)", () => {
  let outDir: string;
  let prodServer: import("node:http").Server | undefined;
  let prodUrl: string;

  beforeAll(async () => {
    outDir = await buildPagesFixtureToFreshOutDir(FIXTURE_DIR, "vinext-pages-prod-next-config-");

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    prodServer = unwrapStartedProdServer(
      await startProdServer({
        port: 0,
        host: "127.0.0.1",
        outDir,
      }),
    );
    const addr = prodServer.address() as { port: number };
    prodUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (prodServer) {
      await new Promise<void>((resolve) => prodServer!.close(() => resolve()));
    }
    if (outDir) {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("server entry exports vinextConfig with correct shape", async () => {
    const serverEntryPath = path.join(outDir, "server", "entry.js");
    const serverEntry = await import(pathToFileURL(serverEntryPath).href);
    expect(serverEntry.vinextConfig).toBeDefined();
    expect(serverEntry.vinextConfig.redirects).toBeInstanceOf(Array);
    expect(serverEntry.vinextConfig.rewrites).toBeDefined();
    expect(serverEntry.vinextConfig.headers).toBeInstanceOf(Array);
    expect(typeof serverEntry.vinextConfig.basePath).toBe("string");
    expect(typeof serverEntry.vinextConfig.trailingSlash).toBe("boolean");
  });

  it("applies redirects from next.config.js (/old-about -> /about)", async () => {
    const res = await fetch(`${prodUrl}/old-about`, { redirect: "manual" });
    expect(res.status).toBe(308); // permanent redirect
    expect(res.headers.get("location")).toContain("/about");
  });

  it("answers a next.config.js redirect with its statusCode in production", async () => {
    const res = await fetch(`${prodUrl}/status-code-redirect`, { redirect: "manual" });
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("/about");
  });

  it("applies redirects with repeated dynamic params in production", async () => {
    const res = await fetch(`${prodUrl}/repeat-redirect/hello`, { redirect: "manual" });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("/docs/hello/hello");
  });

  it("applies beforeFiles rewrites from next.config.js (/before-rewrite -> /about)", async () => {
    const res = await fetch(`${prodUrl}/before-rewrite`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("About");
  });

  it("applies rewrites with repeated dynamic params in production", async () => {
    const res = await fetch(`${prodUrl}/repeat-rewrite/hello`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("hello/hello");
  });

  it("applies afterFiles rewrites from next.config.js (/after-rewrite -> /about)", async () => {
    const res = await fetch(`${prodUrl}/after-rewrite`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("About");
  });

  it("does not let afterFiles rewrites override static page routes in production", async () => {
    const res = await fetch(`${prodUrl}/nav-test`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Navigation Test");
    expect(html).not.toContain("This is the about page.");
  });

  it("applies custom headers from next.config.js on /api routes", async () => {
    const res = await fetch(`${prodUrl}/api/hello`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-custom-header")).toBe("vinext");
  });

  // Ported from PR #47 by @ibruno
  it("applies has/missing conditions for next.config.js headers", async () => {
    const guestRes = await fetch(`${prodUrl}/about`);
    expect(guestRes.status).toBe(200);
    expect(guestRes.headers.get("x-guest-only-header")).toBe("1");
    expect(guestRes.headers.get("x-auth-only-header")).toBeNull();

    const authRes = await fetch(`${prodUrl}/about`, {
      headers: { Cookie: "logged-in=1" },
    });
    expect(authRes.status).toBe(200);
    expect(authRes.headers.get("x-auth-only-header")).toBe("1");
    expect(authRes.headers.get("x-guest-only-header")).toBeNull();
  });

  it("has/missing conditions do not see middleware-injected cookies", async () => {
    // When ?inject-login is present, middleware injects logged-in=1 cookie
    // into the request headers. The config has/missing conditions should
    // evaluate against the updated request, not the original.
    const res = await fetch(`${prodUrl}/about?inject-login`);
    expect(res.status).toBe(200);
    // The has:[cookie:logged-in] condition should match
    expect(res.headers.get("x-auth-only-header")).toBeNull();
    // The missing:[cookie:logged-in] condition should NOT match
    expect(res.headers.get("x-guest-only-header")).toBe("1");
  });

  it("config Vary header appends instead of replacing existing values", async () => {
    // The /ssr page has config headers: [{ key: "Vary", value: "Accept-Language" }].
    // If the response already has a Vary header (e.g. from compression),
    // the config value should be appended, not replace it.
    const res = await fetch(`${prodUrl}/ssr`);
    expect(res.status).toBe(200);
    const vary = res.headers.get("vary") ?? "";
    expect(vary).toContain("Accept-Language");
  });

  // afterFiles rewrites run after middleware in the App Router execution order.
  // has/missing conditions on afterFiles rules should evaluate against
  // middleware-modified headers, not the original pre-middleware request.
  it("afterFiles rewrite has/missing conditions see middleware-injected cookies", async () => {
    // Without ?mw-auth, middleware does NOT inject mw-user=1.
    // The has:[cookie:mw-user] afterFiles rule should NOT match → no rewrite.
    const noAuthRes = await fetch(`${prodUrl}/mw-gated-rewrite`);
    expect(noAuthRes.status).toBe(404);

    // With ?mw-auth, middleware injects mw-user=1 into request cookies.
    // The has:[cookie:mw-user] afterFiles rule SHOULD match → rewrite to /about.
    const authRes = await fetch(`${prodUrl}/mw-gated-rewrite?mw-auth`);
    expect(authRes.status).toBe(200);
    const html = await authRes.text();
    expect(html).toContain("About");
  });

  // beforeFiles rewrites run after middleware per the Next.js execution order:
  // headers → redirects → Middleware → beforeFiles → filesystem → afterFiles → fallback.
  // has/missing conditions on beforeFiles rules should evaluate against
  // middleware-modified headers, not the original pre-middleware request.
  it("beforeFiles rewrite has/missing conditions see middleware-injected cookies", async () => {
    // Without ?mw-auth, middleware does NOT inject mw-before-user=1.
    // The has:[cookie:mw-before-user] beforeFiles rule should NOT match → 404.
    const noAuthRes = await fetch(`${prodUrl}/mw-gated-before`);
    expect(noAuthRes.status).toBe(404);

    // With ?mw-auth, middleware injects mw-before-user=1 into request cookies.
    // The has:[cookie:mw-before-user] beforeFiles rule SHOULD match → rewrite to /about.
    const authRes = await fetch(`${prodUrl}/mw-gated-before?mw-auth`);
    expect(authRes.status).toBe(200);
    const html = await authRes.text();
    expect(html).toContain("About");
  });

  it("serves normal pages unaffected by config rules", async () => {
    const res = await fetch(`${prodUrl}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Hello, vinext!");
  });

  // ── Config sources see unreserved escapes canonicalized ──
  // `%61`, `%62` and `%6F` are RFC 3986 unreserved characters, decoded at the
  // request boundary so an encoded alias cannot skip a rule its decoded
  // spelling takes. Reserved escapes keep their raw identity.

  it("matches a percent-encoded unreserved redirect source alias (prod)", async () => {
    const res = await fetch(`${prodUrl}/%6Fld-%61bout`, { redirect: "manual" });
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toContain("/about");
  });

  it("matches a percent-encoded unreserved header source alias (prod)", async () => {
    const res = await fetch(`${prodUrl}/%61pi/hello`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-custom-header")).toBe("vinext");
  });

  it("matches a percent-encoded unreserved rewrite source alias (prod)", async () => {
    const res = await fetch(`${prodUrl}/%62efore-rewrite`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("About");
  });
});

describe("Static export (Pages Router)", () => {
  let pagesBundlePath: string;
  const exportDir = path.resolve(FIXTURE_DIR, "out");

  beforeAll(async () => {
    pagesBundlePath = await buildPagesFixture(FIXTURE_DIR);
  }, 60_000);

  afterAll(() => {
    fs.rmSync(exportDir, { recursive: true, force: true });
  });

  it("exports static pages to HTML files", async () => {
    const { staticExportPages } = await import("../packages/vinext/src/build/static-export.js");
    const { pagesRouter, apiRouter } =
      await import("../packages/vinext/src/routing/pages-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");

    const pagesDir = path.resolve(FIXTURE_DIR, "pages");
    const routes = await pagesRouter(pagesDir);
    const apiRoutes = await apiRouter(pagesDir);
    const config = await resolveNextConfig({ output: "export" });

    const result = await staticExportPages({
      pagesBundlePath,
      routes,
      apiRoutes,
      pagesDir,
      outDir: exportDir,
      config,
    });

    // Should have generated HTML files
    expect(result.pageCount).toBeGreaterThan(0);

    // Index page
    expect(result.files).toContain("index.html");
    const indexHtml = fs.readFileSync(path.join(exportDir, "index.html"), "utf-8");
    expect(indexHtml).toContain("<!DOCTYPE html>");
    expect(indexHtml).toContain("Hello, vinext!");

    // About page
    expect(result.files).toContain("about.html");
    const aboutHtml = fs.readFileSync(path.join(exportDir, "about.html"), "utf-8");
    expect(aboutHtml).toContain("About");
  });

  it("pre-renders dynamic routes from getStaticPaths", async () => {
    // blog/[slug] has getStaticPaths returning hello-world and getting-started
    expect(fs.existsSync(path.join(exportDir, "blog", "hello-world.html"))).toBe(true);
    expect(fs.existsSync(path.join(exportDir, "blog", "getting-started.html"))).toBe(true);

    const blogHtml = fs.readFileSync(path.join(exportDir, "blog", "hello-world.html"), "utf-8");
    expect(blogHtml).toContain("Hello World");
    expect(blogHtml).toContain("hello-world");
  });

  it("generates 404.html", async () => {
    expect(fs.existsSync(path.join(exportDir, "404.html"))).toBe(true);
    const html404 = fs.readFileSync(path.join(exportDir, "404.html"), "utf-8");
    expect(html404).toContain("404");
  });

  it("escapes meta refresh URL to prevent HTML injection", async () => {
    expect(fs.existsSync(path.join(exportDir, "redirect-xss.html"))).toBe(true);
    const html = fs.readFileSync(path.join(exportDir, "redirect-xss.html"), "utf-8");
    expect(html).toContain(
      'content="0;url=foo&quot; /&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;meta x=&quot;"',
    );
    expect(html).not.toContain("<script>alert(1)</script>");
  });

  it("reports errors for pages using getServerSideProps", async () => {
    // The result from the first test should have errors for SSR-only pages
    const { staticExportPages } = await import("../packages/vinext/src/build/static-export.js");
    const { pagesRouter, apiRouter } =
      await import("../packages/vinext/src/routing/pages-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");

    const pagesDir = path.resolve(FIXTURE_DIR, "pages");
    const routes = await pagesRouter(pagesDir);
    const apiRoutes = await apiRouter(pagesDir);
    const config = await resolveNextConfig({ output: "export" });

    const tempDir = path.resolve(FIXTURE_DIR, "out-temp");
    try {
      const result = await staticExportPages({
        pagesBundlePath,
        routes,
        apiRoutes,
        pagesDir,
        outDir: tempDir,
        config,
      });

      // Should report errors for getServerSideProps pages
      const ssrErrors = result.errors.filter((e) => e.error.includes("getServerSideProps"));
      expect(ssrErrors.length).toBeGreaterThan(0);

      // Should warn about API routes
      expect(result.warnings.some((w) => w.includes("API route"))).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("includes __NEXT_DATA__ in exported HTML", async () => {
    const indexHtml = fs.readFileSync(path.join(exportDir, "index.html"), "utf-8");
    expect(indexHtml).toContain("__NEXT_DATA__");
  });

  it("respects trailingSlash config", async () => {
    const { staticExportPages } = await import("../packages/vinext/src/build/static-export.js");
    const { pagesRouter, apiRouter } =
      await import("../packages/vinext/src/routing/pages-router.js");
    const { loadNextConfig, resolveNextConfig } =
      await import("../packages/vinext/src/config/next-config.js");

    const pagesDir = path.resolve(FIXTURE_DIR, "pages");
    const routes = await pagesRouter(pagesDir);
    const apiRoutes = await apiRouter(pagesDir);
    const trailingConfig = {
      ...(await loadNextConfig(FIXTURE_DIR)),
      trailingSlash: true,
    };
    const trailingPagesBundlePath = await buildPagesFixture(FIXTURE_DIR, trailingConfig);
    const config = await resolveNextConfig({ ...trailingConfig, output: "export" });

    const trailingDir = path.resolve(FIXTURE_DIR, "out-trailing");
    try {
      const result = await staticExportPages({
        pagesBundlePath: trailingPagesBundlePath,
        routes,
        apiRoutes,
        pagesDir,
        outDir: trailingDir,
        config,
      });

      // With trailingSlash, about → about/index.html
      expect(result.files).toContain("about/index.html");
      expect(fs.existsSync(path.join(trailingDir, "about", "index.html"))).toBe(true);

      // Ported from Next.js: test/production/export-404/export-404.test.ts
      // https://github.com/vercel/next.js/blob/canary/test/production/export-404/export-404.test.ts
      expect(result.files).toContain("404.html");
      expect(result.files).toContain("404/index.html");
      expect(fs.readFileSync(path.join(trailingDir, "404.html"), "utf-8")).toBe(
        fs.readFileSync(path.join(trailingDir, "404", "index.html"), "utf-8"),
      );
    } finally {
      fs.rmSync(trailingDir, { recursive: true, force: true });
    }
  });
});

describe("Pages Router production rewrite status reason phrases", () => {
  it("drops stale statusText when middleware rewrite status overrides an API response status", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-rewrite-status-text-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const outDir = path.join(tmpRoot, "dist");

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages", "api"), { recursive: true });

      await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
      await fsp.writeFile(path.join(tmpRoot, "next.config.mjs"), `export default {};\n`);
      await fsp.writeFile(
        path.join(tmpRoot, "middleware.ts"),
        `import { NextResponse } from "next/server";
export function middleware(request) {
  const url = new URL(request.url);
  if (url.pathname === "/blocked") {
    return NextResponse.rewrite(new URL("/api/parse", request.url), { status: 403 });
  }
  return NextResponse.next();
}
`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "api", "parse.ts"),
        `export default function handler(req, res) {
  res.status(200).json(req.body ?? null);
}
`,
      );

      await build({
        root: tmpRoot,
        configFile: false,
        plugins: [vinext()],
        logLevel: "silent",
        build: {
          outDir: path.join(outDir, "server"),
          ssr: "virtual:vinext-server-entry",
          rolldownOptions: { output: { entryFileNames: "entry.js" } },
        },
      });
      await build({
        root: tmpRoot,
        configFile: false,
        plugins: [vinext()],
        logLevel: "silent",
        build: {
          outDir: path.join(outDir, "client"),
          manifest: true,
          ssrManifest: true,
          rolldownOptions: { input: "virtual:vinext-client-entry" },
        },
      });

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const prodServer = unwrapStartedProdServer(
        await startProdServer({
          port: 0,
          host: "127.0.0.1",
          outDir,
        }),
      );

      try {
        const addr = prodServer.address() as { port: number };
        const res = await fetch(`http://127.0.0.1:${addr.port}/blocked`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: `{"message":Invalid"}`,
        });

        expect(res.status).toBe(403);
        expect(res.statusText).toBe("Forbidden");
        expect(await res.text()).toBe("Invalid JSON");
      } finally {
        await new Promise<void>((resolve) => prodServer.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("Pages Router production no-body rewrite statuses", () => {
  let tmpRoot: string;
  let outDir: string;
  let prodServer: import("node:http").Server;
  let prodUrl: string;

  beforeAll(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-no-body-rewrite-"));
    outDir = path.join(tmpRoot, "dist");

    await fsp.symlink(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(tmpRoot, "node_modules"),
      "junction",
    );
    await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });

    await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
    await fsp.writeFile(path.join(tmpRoot, "next.config.mjs"), `export default {};\n`);
    await fsp.writeFile(
      path.join(tmpRoot, "middleware.ts"),
      `import { NextResponse } from "next/server";
export function middleware(request) {
  const url = new URL(request.url);
  const match = url.pathname.match(/^\\/status-(204|205|304)$/);
  if (match) {
    const response = NextResponse.rewrite(new URL("/target", request.url), {
      status: Number(match[1]),
    });
    response.headers.set("x-custom-middleware", "active");
    return response;
  }
  const apiMatch = url.pathname.match(/^\\/api-status-(204|205|304)$/);
  if (!apiMatch) return NextResponse.next();
  const response = NextResponse.rewrite(new URL("/api/target", request.url), {
    status: Number(apiMatch[1]),
  });
  response.headers.set("x-custom-middleware", "active");
  return response;
}
`,
    );
    await fsp.writeFile(
      path.join(tmpRoot, "pages", "index.tsx"),
      `export default function Home() {
  return <div>home</div>;
}
`,
    );
    await fsp.writeFile(
      path.join(tmpRoot, "pages", "target.tsx"),
      `export default function TargetPage() {
  return <div>TARGET PAGE</div>;
}
`,
    );
    await fsp.mkdir(path.join(tmpRoot, "pages", "api"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpRoot, "pages", "api", "target.ts"),
      `export default function handler(req, res) {
  res.status(200).json({ ok: true });
}
`,
    );

    await buildPagesFixtureToOutDir(tmpRoot, outDir);

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    prodServer = unwrapStartedProdServer(
      await startProdServer({
        port: 0,
        host: "127.0.0.1",
        outDir,
        noCompression: true,
      }),
    );
    const addr = prodServer.address() as { port: number };
    prodUrl = `http://127.0.0.1:${addr.port}`;
  }, 60000);

  afterAll(async () => {
    if (prodServer) {
      await new Promise<void>((resolve) => prodServer.close(() => resolve()));
    }
    if (tmpRoot) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  for (const statusCode of [204, 205, 304]) {
    it(`preserves middleware rewrite status ${statusCode} for Pages SSR responses in production`, async () => {
      const res = await fetch(`${prodUrl}/status-${statusCode}`);

      expect(res.status).toBe(statusCode);
      expect(res.headers.get("x-custom-middleware")).toBe("active");
      expect(await res.text()).toBe("");
    });
  }

  for (const statusCode of [204, 205, 304]) {
    it(`drops body headers for middleware rewrite status ${statusCode} on Pages API responses in production`, async () => {
      // Parity targets:
      // - Next.js skips forwarding middleware content-length in route resolution.
      // https://raw.githubusercontent.com/vercel/next.js/canary/packages/next/src/server/lib/router-utils/resolve-routes.ts
      // - Next.js sends bodyless responses by ending the Node response without piping the body.
      // https://raw.githubusercontent.com/vercel/next.js/canary/packages/next/src/server/send-response.ts
      const res = await fetch(`${prodUrl}/api-status-${statusCode}`);

      expect(res.status).toBe(statusCode);
      expect(res.headers.get("x-custom-middleware")).toBe("active");
      expect(res.headers.get("content-type")).toBeNull();
      expect(res.headers.get("content-length")).toBeNull();
      expect(await res.text()).toBe("");
    });
  }
});

// Ported from Next.js: test/e2e/async-modules/index.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/async-modules/index.test.ts
//
// Verifies that page modules using top-level await (async modules) render
// their resolved data, not empty content. This covers the Pages Router
// production build path where `_app.tsx` and the page module each contain
// `await` at the module top level. Vite/Rolldown must propagate TLA through
// the generated SSR entry's static imports so the entry awaits these modules
// before reading their default exports.
describe("Pages Router top-level await (async modules) in production", () => {
  let tmpRoot: string;
  let outDir: string;
  let prodServer: import("node:http").Server;
  let prodUrl: string;

  beforeAll(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-async-modules-"));
    outDir = path.join(tmpRoot, "dist");
    await fsp.symlink(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(tmpRoot, "node_modules"),
      "junction",
    );
    await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
    await fsp.mkdir(path.join(tmpRoot, "pages", "api"), { recursive: true });

    await fsp.writeFile(
      path.join(tmpRoot, "pages", "_app.tsx"),
      `const appValue = await Promise.resolve("hello");
export default function MyApp({ Component, pageProps }: any) {
  return <Component {...pageProps} appValue={appValue} />;
}
`,
    );

    await fsp.writeFile(
      path.join(tmpRoot, "pages", "index.tsx"),
      `const value = await Promise.resolve(42);
export default function Index({ appValue }: any) {
  return (
    <main>
      <div id="app-value">{appValue}</div>
      <div id="page-value">{value}</div>
    </main>
  );
}
`,
    );

    await fsp.writeFile(
      path.join(tmpRoot, "pages", "gssp.tsx"),
      `const gsspValue = await Promise.resolve(42);
export async function getServerSideProps() {
  return { props: { gsspValue } };
}
export default function Page({ gsspValue }: any) {
  return <div id="gssp-value">{gsspValue}</div>;
}
`,
    );

    await fsp.writeFile(
      path.join(tmpRoot, "pages", "gsp.tsx"),
      `const gspValue = await Promise.resolve(42);
export async function getStaticProps() {
  return { props: { gspValue } };
}
export default function Page({ gspValue }: any) {
  return <div id="gsp-value">{gspValue}</div>;
}
`,
    );

    await fsp.writeFile(
      path.join(tmpRoot, "pages", "api", "hello.ts"),
      `const value = await Promise.resolve(42);
export default function handler(_req: any, res: any) {
  res.status(200).json({ value });
}
`,
    );

    // Class-based Document. Mirrors the original Next.js async-modules
    // fixture (pages/_document.jsx) which uses `class MyDocument extends
    // Document` and provides `docValue` through a `static async
    // getInitialProps()` override that itself uses top-level `await`. This
    // requires (a) the `next/document` default export to be a class, not a
    // function — otherwise React refuses to construct MyDocument and throws
    // "Class constructor cannot be invoked without 'new'", and (b) the SSR
    // pipeline to invoke `Document.getInitialProps()` and pass the resolved
    // props to the Document element, so `this.props.docValue` is defined at
    // render time (Next.js's render.tsx does this in `documentElement`).
    await fsp.writeFile(
      path.join(tmpRoot, "pages", "_document.tsx"),
      `import Document, { Html, Head, Main, NextScript } from "next/document";
const docValue = await Promise.resolve("doc value");
export default class MyDocument extends Document<{ docValue: string }> {
  static async getInitialProps(ctx: any) {
    const initialProps = await Document.getInitialProps(ctx);
    return { ...initialProps, docValue };
  }
  render() {
    return (
      <Html>
        <Head />
        <body>
          <div id="doc-value">{(this.props as any).docValue}</div>
          <Main />
          <NextScript />
        </body>
      </Html>
    );
  }
}
`,
    );

    // Custom 404 page using top-level await. Mirrors Next.js async-modules
    // pages/404.jsx — the page module must resolve its top-level await before
    // the 404 handler renders it.
    await fsp.writeFile(
      path.join(tmpRoot, "pages", "404.tsx"),
      `const content = await Promise.resolve("hi y'all");
export default function Custom404() {
  return <h1 id="content-404">{content}</h1>;
}
`,
    );

    await buildPagesFixtureToOutDir(tmpRoot, outDir);
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    prodServer = unwrapStartedProdServer(
      await startProdServer({
        port: 0,
        host: "127.0.0.1",
        outDir,
      }),
    );
    const addr = prodServer.address() as { port: number };
    prodUrl = `http://127.0.0.1:${addr.port}`;
  }, 120000);

  afterAll(async () => {
    if (prodServer) {
      await new Promise<void>((resolve) => prodServer.close(() => resolve()));
    }
    if (tmpRoot) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("renders an index page whose _app and page both use top-level await", async () => {
    const res = await fetch(`${prodUrl}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<div id="app-value">hello</div>');
    expect(html).toContain('<div id="page-value">42</div>');
  });

  it("renders a page whose module-level await runs before getServerSideProps", async () => {
    const res = await fetch(`${prodUrl}/gssp`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<div id="gssp-value">42</div>');
  });

  it("renders a page whose module-level await runs before getStaticProps", async () => {
    const res = await fetch(`${prodUrl}/gsp`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<div id="gsp-value">42</div>');
  });

  it("serves an API route whose module uses top-level await", async () => {
    const res = await fetch(`${prodUrl}/api/hello`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ value: 42 });
  });

  it("renders an async class-based _document.tsx with resolved TLA values", async () => {
    const res = await fetch(`${prodUrl}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<div id="doc-value">doc value</div>');
  });

  // Ported from Next.js: test/e2e/async-modules/index.test.ts
  //   ('can render async 404 pages')
  // The 404 page module uses top-level `await`. When the prod server falls
  // through to the custom 404 it must render that module's resolved content.
  it("renders a custom 404.tsx whose module uses top-level await", async () => {
    const res = await fetch(`${prodUrl}/dhiuhefoiahjeoij`);
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain(`<h1 id="content-404">hi y&#x27;all</h1>`);
  });
});

// Ported from Next.js: test/e2e/import-meta/import-meta.test.ts
// https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/import-meta/import-meta.test.ts
describe("Pages Router import.meta.url in production", () => {
  let tmpRoot: string;
  let outDir: string;
  let prodServer: import("node:http").Server;
  let prodUrl: string;

  function decodeHtmlText(text: string): string {
    return text.replace(/&amp;/g, "&").replace(/&quot;/g, '"');
  }

  function collectJavaScriptFiles(dir: string): string[] {
    const files: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...collectJavaScriptFiles(fullPath));
      } else if (entry.isFile() && entry.name.endsWith(".js")) {
        files.push(fullPath);
      }
    }
    return files;
  }

  beforeAll(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-import-meta-url-"));
    outDir = path.join(tmpRoot, "dist");

    await fsp.symlink(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(tmpRoot, "node_modules"),
      "junction",
    );
    await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
    await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpRoot, "pages", "_app.tsx"),
      `export default function MyApp({ Component, pageProps }: any) {
  return <Component {...pageProps} />;
}
`,
    );
    await fsp.writeFile(
      path.join(tmpRoot, "pages", "index.tsx"),
      `export default function Page() {
  const data = { url: import.meta.url };
  return <div id="test-data">{JSON.stringify(data)}</div>;
}
`,
    );

    await buildPagesFixtureToOutDir(tmpRoot, outDir);
    const { runPrerender } = await import("../packages/vinext/src/build/run-prerender.js");
    await runPrerender({
      root: tmpRoot,
      pagesBundlePath: path.join(outDir, "server", "entry.js"),
      concurrency: 1,
    });

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    prodServer = unwrapStartedProdServer(
      await startProdServer({
        port: 0,
        host: "127.0.0.1",
        outDir,
      }),
    );
    const addr = prodServer.address() as { port: number };
    prodUrl = `http://127.0.0.1:${addr.port}`;
  }, 120000);

  afterAll(async () => {
    if (prodServer) {
      await new Promise<void>((resolve) => prodServer.close(() => resolve()));
    }
    if (tmpRoot) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("preserves the page module file URL during server rendering", async () => {
    const res = await fetch(`${prodUrl}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const match = html.match(/<div id="test-data">([^<]*)<\/div>/);
    expect(match).not.toBeNull();
    const data = JSON.parse(decodeHtmlText(match![1])) as { url: string };

    expect(data.url).toMatch(/^file:\/\/\//);
    expect(data.url).toMatch(/\/pages\/index\.tsx$/);
    expect(data.url).not.toContain("/dist/server/entry.js");
  });

  it("normalizes the page module file URL in the client page chunk", () => {
    const jsFiles = collectJavaScriptFiles(path.join(outDir, "client"));
    const clientCode = jsFiles.map((file) => fs.readFileSync(file, "utf8")).join("\n");

    expect(clientCode).toContain("file:///ROOT/pages/index.tsx");
    expect(clientCode).not.toContain("/dist/server/entry.js");
  });
});

describe("router __NEXT_DATA__ correctness (Pages Router)", () => {
  let routerServer: ViteDevServer;
  let routerBaseUrl: string;

  function readNextData(html: string) {
    const match = html.match(
      /<script id="__NEXT_DATA__" type="application\/json"(?: nonce="[^"]+")?>([\s\S]*?)<\/script>/,
    );
    expect(match).toBeTruthy();
    return JSON.parse(match![1]);
  }

  beforeAll(async () => {
    ({ server: routerServer, baseUrl: routerBaseUrl } = await startFixtureServer(FIXTURE_DIR));
  });

  afterAll(async () => {
    await routerServer?.close();
  });

  it("dynamic route params are included in __NEXT_DATA__.query", async () => {
    const res = await fetch(`${routerBaseUrl}/blog/hello-world`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const nextData = readNextData(html);
    expect(nextData.query).toEqual({ slug: "hello-world" });
    expect(nextData.page).toBe("/blog/[slug]");
  });

  it("__NEXT_DATA__.page is the route pattern, not the actual path", async () => {
    const res = await fetch(`${routerBaseUrl}/posts/hello-world`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const nextData = readNextData(html);
    expect(nextData.page).toBe("/posts/[id]");
    expect(nextData.query.id).toBe("hello-world");
  });

  it("catch-all route pattern in __NEXT_DATA__.page", async () => {
    const res = await fetch(`${routerBaseUrl}/docs/a/b/c`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const nextData = readNextData(html);
    expect(nextData.page).toBe("/docs/[...slug]");
  });

  it("__NEXT_DATA__ includes isFallback: false", async () => {
    const res = await fetch(`${routerBaseUrl}/blog/hello-world`);
    const html = await res.text();
    const nextData = readNextData(html);
    expect(nextData.isFallback).toBe(false);
  });

  it("static page __NEXT_DATA__.page is the pathname", async () => {
    const res = await fetch(`${routerBaseUrl}/about`);
    const html = await res.text();
    const nextData = readNextData(html);
    expect(nextData.page).toBe("/about");
  });

  // Ported from Next.js: test/e2e/prerender.test.ts
  // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/prerender.test.ts
  it("omits gsp from __NEXT_DATA__ for non-GSP pages", async () => {
    const res = await fetch(`${routerBaseUrl}/about`);
    const html = await res.text();
    const nextData = readNextData(html);
    expect("gsp" in nextData).toBe(false);
  });

  it("shallow-test page returns correct __NEXT_DATA__ with GSSP props", async () => {
    const res = await fetch(`${routerBaseUrl}/shallow-test`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const nextData = readNextData(html);
    expect(nextData.page).toBe("/shallow-test");
    expect(nextData.props.pageProps.gsspCallId).toBeGreaterThan(0);
  });

  // Ported from Next.js: test/e2e/middleware-dynamic-basepath-matcher-rewrites
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-dynamic-basepath-matcher-rewrites
  // Regression test for GitHub issue #1196 — catch-all + basePath + rewrites + middleware.
  it("catch-all route params are preserved with basePath + rewrites + middleware", async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-catchall-basepath-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");

    try {
      await fsp.symlink(rootNodeModules, path.join(tmpRoot, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });

      await fsp.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }));
      await fsp.writeFile(
        path.join(tmpRoot, "next.config.mjs"),
        `export default {
          basePath: "/docs",
          async rewrites() {
            return {
              beforeFiles: [
                { source: "/before-rewrite", destination: "/about" },
              ],
            };
          },
        };\n`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "middleware.ts"),
        `import { NextResponse } from "next/server";
export const config = { matcher: "/:path*" };
export default function middleware() {
  return NextResponse.next();
}
`,
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "[...path].tsx"),
        `export default function CatchAllPage({ path }: { path: string[] }) {
          return (
            <div>
              <h1 data-testid="page-title">CatchAll</h1>
              <p data-testid="query-path">{JSON.stringify(path)}</p>
            </div>
          );
        }

        export async function getServerSideProps({ params }: { params: { path: string[] } }) {
          return { props: { path: params.path } };
        }
`,
      );

      const { server, baseUrl } = await startFixtureServer(tmpRoot);
      try {
        const res = await fetch(`${baseUrl}/docs/first`);
        expect(res.status).toBe(200);
        const html = await res.text();
        const nextData = readNextData(html);
        expect(nextData.page).toBe("/[...path]");
        expect(nextData.query).toEqual({ path: ["first"] });
        expect(html).toContain("CatchAll");
      } finally {
        await server.close();
      }
    } finally {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("Pages Router response lifecycle", () => {
  it("drains after() callbacks when a Node response finishes", async () => {
    vi.resetModules();

    try {
      const [{ createSSRHandler }, { after }] = await Promise.all([
        import("../packages/vinext/src/server/dev-server.js"),
        import("../packages/vinext/src/shims/server.js"),
      ]);
      const routeFile = "/virtual/after-page.tsx";
      let callbackRan = false;
      const runner = {
        async import(id: string) {
          if (id === "vinext/head-state" || id === "vinext/router-state") return {};
          if (id === "next/router") {
            return {
              default: {},
              setSSRContext() {},
            };
          }
          if (id === routeFile) {
            return {
              default() {
                return null;
              },
              getServerSideProps({ res }: { res: { end(body: string): void } }) {
                after(() => {
                  callbackRan = true;
                });
                res.end("done");
                return { props: {} };
              },
            };
          }
          throw new Error(`Unexpected module load: ${id}`);
        },
      };
      const server = {
        config: { root: "/", base: "/" },
      } as unknown as ViteDevServer;
      const handler = createSSRHandler(
        server,
        runner,
        [
          {
            pattern: "/after",
            patternParts: ["after"],
            filePath: routeFile,
            isDynamic: false,
            params: [],
          },
        ],
        "/virtual/pages",
      );

      const listeners = new Map<string, Array<() => void>>();
      const res = {
        statusCode: 200,
        writableEnded: false,
        on(event: string, listener: () => void) {
          const eventListeners = listeners.get(event) ?? [];
          eventListeners.push(listener);
          listeners.set(event, eventListeners);
          return this;
        },
        getHeaders() {
          return {};
        },
        end(body: string) {
          expect(body).toBe("done");
          this.writableEnded = true;
          for (const listener of listeners.get("finish") ?? []) listener();
        },
      } as any;

      await handler({ method: "GET", headers: {} } as any, res, "/after");
      await vi.waitFor(() => expect(callbackRan).toBe(true));
    } finally {
      vi.resetModules();
      vi.restoreAllMocks();
    }
  });
});

// Next.js passes the exact object returned by custom App.getInitialProps through
// renderPageTree, so an omitted pageProps key remains absent until page data adds it.
// https://github.com/vercel/next.js/blob/canary/packages/next/src/server/render.tsx
describe("custom App optional pageProps envelope parity", () => {
  const fixtureDir = path.resolve(import.meta.dirname, "fixtures/pages-app-props");
  let devServer: ViteDevServer;
  let devUrl: string;
  let prodServer: import("node:http").Server;
  let prodUrl: string;
  let outDir: string;

  beforeAll(async () => {
    ({ server: devServer, baseUrl: devUrl } = await startFixtureServer(fixtureDir));

    outDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-app-props-"));
    await buildPagesFixtureToOutDir(fixtureDir, outDir);
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    prodServer = unwrapStartedProdServer(
      await startProdServer({
        port: 0,
        host: "127.0.0.1",
        outDir,
      }),
    );
    const address = prodServer.address() as { port: number };
    prodUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await devServer?.close();
    if (prodServer) {
      await new Promise<void>((resolve) => prodServer.close(() => resolve()));
    }
    if (outDir) {
      await fsp.rm(outDir, { recursive: true, force: true });
    }
  });

  for (const mode of ["dev", "prod"] as const) {
    it(`preserves an omitted pageProps key and custom App props in ${mode}`, async () => {
      const baseUrl = mode === "dev" ? devUrl : prodUrl;
      const response = await fetch(`${baseUrl}/missing`);
      expect(response.status).toBe(200);
      const html = await response.text();

      expect(html).toContain('<div id="has-page-props">false</div>');
      expect(html).toContain('<div id="app-extra">custom-extra</div>');
      expect(html).toContain('<div id="page-content">missing pageProps</div>');
    });

    it(`keeps custom and page getInitialProps pageProps unchanged in ${mode}`, async () => {
      const baseUrl = mode === "dev" ? devUrl : prodUrl;

      const customResponse = await fetch(`${baseUrl}/with-page-props`);
      expect(customResponse.status).toBe(200);
      const customHtml = await customResponse.text();
      expect(customHtml).toContain('<div id="has-page-props">true</div>');
      expect(customHtml).toContain('<div id="app-extra">custom-extra</div>');
      expect(customHtml).toContain('<div id="page-content">from-app</div>');

      const pageResponse = await fetch(`${baseUrl}/page-gip`);
      expect(pageResponse.status).toBe(200);
      const pageHtml = await pageResponse.text();
      expect(pageHtml).toContain('<div id="has-page-props">true</div>');
      expect(pageHtml).toContain('<div id="app-extra">custom-extra</div>');
      expect(pageHtml).toContain('<div id="page-content">from-page</div>');

      const nullResponse = await fetch(`${baseUrl}/null-page-props`);
      expect(nullResponse.status).toBe(200);
      const nullHtml = await nullResponse.text();
      expect(nullHtml).toContain('<div id="has-page-props">true</div>');
      expect(nullHtml).toContain('<div id="page-props-json">null</div>');

      const stringResponse = await fetch(`${baseUrl}/string-page-props`);
      expect(stringResponse.status).toBe(200);
      const stringHtml = await stringResponse.text();
      expect(stringHtml).toContain('<div id="has-page-props">true</div>');
      expect(stringHtml).toContain('<div id="page-props-json">&quot;hi&quot;</div>');

      const gsspResponse = await fetch(`${baseUrl}/gssp-array`);
      expect(gsspResponse.status).toBe(200);
      const gsspHtml = await gsspResponse.text();
      expect(gsspHtml).toContain(
        '<div id="page-props-json">{&quot;0&quot;:&quot;first&quot;,&quot;1&quot;:&quot;second&quot;,&quot;fromData&quot;:&quot;gssp&quot;}</div>',
      );
    });
  }

  // Next.js renders App with `{ ...props, router }`. Production verifies the
  // ISR MISS -> HIT transition; development reruns GSP for each request.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/render.tsx
  // https://github.com/vercel/next.js/blob/canary/test/e2e/prerender.test.ts
  for (const mode of ["dev", "prod"] as const) {
    it(`merges primitive App props and preserves router across repeated GSP renders in ${mode}`, async () => {
      const baseUrl = mode === "dev" ? devUrl : prodUrl;

      const missResponse = await fetch(`${baseUrl}/gsp-string`);
      expect(missResponse.status).toBe(200);
      expect(missResponse.headers.get("x-nextjs-cache")).toBe(mode === "dev" ? "HIT" : "MISS");
      if (mode === "dev") {
        expect(missResponse.headers.get("cache-control")).toBe("no-store");
      }
      const missHtml = await missResponse.text();
      expect(missHtml).toContain(
        '<div id="page-props-json">{&quot;0&quot;:&quot;h&quot;,&quot;1&quot;:&quot;i&quot;,&quot;fromData&quot;:&quot;gsp&quot;}</div>',
      );
      expect(missHtml).toContain('<div id="app-router-pathname">/gsp-string</div>');

      const hitResponse = await fetch(`${baseUrl}/gsp-string`);
      expect(hitResponse.status).toBe(200);
      expect(hitResponse.headers.get("x-nextjs-cache")).toBe("HIT");
      const hitHtml = await hitResponse.text();
      expect(hitHtml).toContain(
        '<div id="page-props-json">{&quot;0&quot;:&quot;h&quot;,&quot;1&quot;:&quot;i&quot;,&quot;fromData&quot;:&quot;gsp&quot;}</div>',
      );
      expect(hitHtml).toContain('<div id="app-router-pathname">/gsp-string</div>');
    });
  }

  // Next.js ignores a response App.getInitialProps sent for a getStaticProps
  // page (`isResSent(res) && !isSSG`): the visitor gets the sent response, but
  // the page is still rendered and stored.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/render.tsx
  it("stores a GSP page whose App.getInitialProps sent the response in prod", async () => {
    const missResponse = await fetch(`${prodUrl}/gsp-sent-response`, { redirect: "manual" });
    expect(missResponse.status).toBe(302);
    expect(missResponse.headers.get("location")).toBe("/missing");
    await missResponse.body?.cancel();

    await vi.waitFor(async () => {
      const hitResponse = await fetch(`${prodUrl}/gsp-sent-response`, { redirect: "manual" });
      expect(hitResponse.status).toBe(200);
      expect(hitResponse.headers.get("x-nextjs-cache")).toBe("HIT");
      expect(await hitResponse.text()).toContain('<div id="page-content">gsp-sent-response</div>');
    });
  });

  // Next.js pages-handler.ts gives every render that is not a getStaticProps
  // result `revalidate: 0` (`!hasStaticProps`), so a page rendered through a
  // page or custom App getInitialProps is never cached by a shared cache.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/route-modules/pages/pages-handler.ts
  it("never caches custom and page getInitialProps renders in prod", async () => {
    const neverCache = "private, no-cache, no-store, max-age=0, must-revalidate";

    const appOnly = await fetch(`${prodUrl}/with-page-props`);
    expect(appOnly.status).toBe(200);
    expect(appOnly.headers.get("cache-control")).toBe(neverCache);
    const html = await appOnly.text();
    const buildId = /"buildId":"([^"]+)"/.exec(html)?.[1];
    expect(buildId).toBeTruthy();

    const page = await fetch(`${prodUrl}/page-gip`);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe(neverCache);
    await page.body?.cancel();

    for (const pathname of ["with-page-props", "page-gip"]) {
      const data = await fetch(`${prodUrl}/_next/data/${buildId}/${pathname}.json`, {
        headers: { "x-nextjs-data": "1" },
      });
      expect(data.status).toBe(200);
      expect(data.headers.get("cache-control")).toBe(neverCache);
      await data.body?.cancel();
    }

    // Next.js only fills a missing raw res value: `[]` is set (and sends no
    // header line), an empty string is not.
    const arrayData = await fetch(
      `${prodUrl}/_next/data/${buildId}/page-gip.json?cacheControl=array`,
      { headers: { "x-nextjs-data": "1" } },
    );
    expect(arrayData.status).toBe(200);
    expect(arrayData.headers.get("cache-control")).toBeNull();
    await arrayData.body?.cancel();
    const emptyData = await fetch(
      `${prodUrl}/_next/data/${buildId}/page-gip.json?cacheControl=empty`,
      { headers: { "x-nextjs-data": "1" } },
    );
    expect(emptyData.status).toBe(200);
    expect(emptyData.headers.get("cache-control")).toBe(neverCache);
    await emptyData.body?.cancel();

    // getStaticProps results keep their ISR policy under the custom App,
    // including a notFound drawn by the built-in error page.
    const notFound = await fetch(`${prodUrl}/gsp-not-found-revalidate`);
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get("cache-control")).toMatch(/^s-maxage=60, stale-while-revalidate/);
    await notFound.body?.cancel();
  });

  // Next.js dev sets its development page Cache-Control after the 404 render,
  // so custom App code cannot make a per-request notFound document cacheable.
  it("keeps the development Cache-Control on a getServerSideProps notFound in dev", async () => {
    const response = await fetch(`${devUrl}/gssp-not-found`);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await response.body?.cancel();

    // The getServerSideProps default is set before the 404 render, so a
    // custom App that ends that render early still sends it.
    const ended = await fetch(`${devUrl}/gssp-not-found?end=true`);
    expect(ended.status).toBe(404);
    expect(await ended.text()).toBe("ended by App.getInitialProps");
    expect(ended.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
  });
});

describe("Pages production asset manifest reuse", () => {
  it.each([false, true])(
    "avoids cold and repeated metadata scans (registered manifest: %s)",
    async (registered) => {
      const root = await fsp.realpath(
        await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-manifest-reuse-")),
      );
      try {
        await fsp.symlink(
          path.resolve(import.meta.dirname, "../node_modules"),
          path.join(root, "node_modules"),
          "junction",
        );
        await fsp.mkdir(path.join(root, "pages"));
        await fsp.writeFile(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
        await fsp.writeFile(path.join(root, "pages", "_app.tsx"), PAGES_APP_COMPONENT);
        await fsp.writeFile(
          path.join(root, "pages", "index.tsx"),
          `
import styles from "./style.module.css";
export const getServerSideProps = () => ({ props: {} });
export default function Page() { return <p className={styles.text}>manifest reuse</p>; }
`,
        );
        // A CSS Module: a Pages-only app may import global CSS only from _app.
        await fsp.writeFile(path.join(root, "pages", "style.module.css"), ".text { color: red }");
        await fsp.copyFile(
          path.join(root, "pages", "index.tsx"),
          path.join(root, "pages", "other.tsx"),
        );
        const builder = await createBuilder({
          root,
          configFile: false,
          plugins: [vinext({ disableAppRouter: true })],
          logLevel: "silent",
        });
        await builder.buildApp();

        const { default: assets } = await import(
          pathToFileURL(path.join(root, "dist/vinext-client-assets.js")).href
        );
        const scans = { manifest: 0, cssGraph: 0, lazyChunks: 0 };
        const clientBuildManifest = JSON.parse(
          await fsp.readFile(path.join(root, "dist/client/.vite/manifest.json"), "utf-8"),
        ) as Record<string, ClientBuildManifestEntry>;
        const frameworkFile = Object.values(clientBuildManifest).find(
          (chunk) => chunk.name === "framework",
        )!.file!;
        const vinextRuntimeFile = Object.values(clientBuildManifest).find(
          (chunk) => chunk.name === "vinext",
        )!.file!;
        // Model a large app without making the test compile thousands of pages.
        for (let i = 0; i < 3000; i++) {
          assets.ssrManifest[`components/unused-${i}.tsx`] = [frameworkFile];
          assets.cssGraph[`components/unused-${i}.tsx`] = { css: [] };
          assets.lazyChunks.push(`_next/static/chunks/lazy-${i}.js`);
        }
        const instrumentManifest = (manifest: Record<string, string[]>) =>
          new Proxy(manifest, {
            ownKeys(target) {
              scans.manifest++;
              return Reflect.ownKeys(target);
            },
          });
        const callerManifest = registered
          ? null
          : instrumentManifest(structuredClone(assets.ssrManifest));
        assets.ssrManifest = instrumentManifest(assets.ssrManifest);
        assets.cssGraph = new Proxy(assets.cssGraph, {
          ownKeys(target) {
            scans.cssGraph++;
            return Reflect.ownKeys(target);
          },
        });
        assets.lazyChunks = new Proxy(assets.lazyChunks, {
          get(target, key, receiver) {
            if (key === Symbol.iterator) scans.lazyChunks++;
            return Reflect.get(target, key, receiver);
          },
        });
        const entry = await import(pathToFileURL(path.join(root, "dist/server/entry.js")).href);
        const render = async (pathname = "/") => {
          const response = await entry.renderPage(
            new Request(`http://localhost${pathname}`),
            pathname,
            callerManifest,
          );
          expect(response.status).toBe(200);
          return response.text();
        };
        const first = await render();
        expect(first).toContain("manifest reuse");
        expect(first).toContain('rel="stylesheet"');
        expect(first).toContain(frameworkFile);
        // Hash-only names carry no chunk name; shared chunks still get tags
        // through the registered build list, even for a caller's manifest copy.
        expect(first).toContain(`src="/${vinextRuntimeFile}"`);
        expect(first).not.toContain("lazy-2999.js");
        const initialScans = { ...scans };
        // A caller-supplied manifest is indexed once for page lookups; shared
        // chunks come from the registered build list without a scan.
        expect(initialScans.manifest).toBe(registered ? 0 : 1);
        expect(initialScans.cssGraph).toBe(0);
        expect(initialScans.lazyChunks).toBeGreaterThan(0);
        for (let i = 0; i < 3; i++) expect(await render()).toBe(first);
        expect(await render("/other")).toContain("manifest reuse");
        expect(scans).toEqual(initialScans);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
    120000,
  );
});

// Ported from Next.js: test/e2e/404-page/404-page.test.ts (declaration files
// next to pages). Next.js createPagesMapping (build/route-discovery.ts) skips
// `.d.ts` files when `ts` is a page extension, `_app` and `_document`
// included, and Turbopack always skips them.
describe("Pages Router declaration special files", () => {
  const fixtureDir = path.resolve(import.meta.dirname, "fixtures/pages-declaration-special-files");

  it("does not use _app.d.ts or _document.d.ts in dev", async () => {
    const { server, baseUrl } = await startFixtureServer(fixtureDir);
    try {
      const res = await fetch(`${baseUrl}/`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Declaration special files home");
      // Dev falls back to the default _app/_document for a missing default
      // export, so check the declarations were never loaded.
      for (const file of ["_app.d.ts", "_document.d.ts"]) {
        const filePath = toSlash(path.join(fixtureDir, "pages", file));
        expect(server.environments.ssr.moduleGraph.getModulesByFile(filePath)).toBeUndefined();
      }
    } finally {
      await server.close();
    }
  }, 60_000);

  it("does not use _app.d.ts or _document.d.ts in a production build", async () => {
    const entryPath = await buildPagesFixture(fixtureDir);
    try {
      const entry = await import(pathToFileURL(entryPath).href);
      const res = await entry.renderPage(new Request("http://localhost/"), "/", null);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Declaration special files home");
    } finally {
      fs.rmSync(path.dirname(path.dirname(entryPath)), { recursive: true, force: true });
    }
  }, 120_000);
});

// Next.js answers getServerSideProps and getStaticProps `notFound` with
// render404(), which loads the 404 page (findPageComponents) before its
// base-server.ts `is404Page` subresource check. A custom 404 that fails to
// load must surface, not hide behind the plain-text 404.
describe("Pages Router dev custom 404 load failure", () => {
  const fixtureDir = path.resolve(import.meta.dirname, "fixtures/pages-broken-404");

  it.each(["/gssp-not-found", "/gsp-not-found"])(
    "loads the custom 404 before answering an image request for %s",
    async (pathname) => {
      const { server, baseUrl } = await startFixtureServer(fixtureDir);
      try {
        const res = await fetch(`${baseUrl}${pathname}`, {
          headers: { "Sec-Fetch-Dest": "image" },
        });
        expect(res.status).toBe(500);
        expect(await res.text()).not.toBe("Not Found");
      } finally {
        await server.close();
      }
    },
    60_000,
  );
});
