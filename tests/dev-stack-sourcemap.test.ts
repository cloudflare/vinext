import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { toSlash } from "pathslash";
import type { ViteDevServer } from "vite";
import { describe, expect, it } from "vite-plus/test";
import {
  decodeVlqSegment,
  installDevStackSourcemapMiddleware,
  mapStackLineWithMetadata,
  originalPositionFor,
  resolveSourceFile,
  VINEXT_ORIGINAL_STACK_TRACE_ENDPOINT,
  type SourceMapPayload,
} from "../packages/vinext/src/server/dev-stack-sourcemap.js";

const SOURCE_MAP = {
  sources: ["./original.tsx"],
  mappings: "AAAA,KASE",
} satisfies SourceMapPayload;

async function mapStackLineForTest(
  ...args: Parameters<typeof mapStackLineWithMetadata>
): Promise<string> {
  return (await mapStackLineWithMetadata(...args)).line;
}

const SITE_FOOTER_SOURCE = [
  "line 1",
  "line 2",
  "line 3",
  "const before = true;",
  "export function SiteFooter() {",
  '  throw new Error("vinext is not ready yet. Stay tuned!");',
  "  return (",
  '    <footer className="mt-auto">',
  "      <div />",
  "    </footer>",
].join("\n");

// Server environment transform ids are resolved, forward-slash paths.
function canonical(file: string): string {
  return toSlash(path.resolve(file));
}

type DevStackMiddleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;

// The config fields that Vite's isFileLoadingAllowed() reads.
type FileAccessConfig = {
  server: { fs: { strict: boolean; allow?: string[] } };
  fsDenyGlob?: (file: string) => boolean;
  safeModulePaths?: Set<string>;
};

// Strict fs access that allows only the given safe module paths.
function strictFileAccess(safeModulePaths: string[] = []): FileAccessConfig {
  return {
    server: { fs: { strict: true, allow: [] } },
    fsDenyGlob: () => false,
    safeModulePaths: new Set(safeModulePaths),
  };
}

// Non-strict fs lets every in-root path through isFileLoadingAllowed.
// The fs.allow/deny gate is covered against a real Vite dev server in
// tests/e2e/app-with-src/original-stack-trace-fs-access.spec.ts.
const NON_STRICT_FILE_ACCESS: FileAccessConfig = { server: { fs: { strict: false } } };

function createServer(
  sourceMap: SourceMapPayload | null = SOURCE_MAP,
  options: {
    root?: string;
    resolveId?: (id: string) => string;
    // Vite 8.4 resolves file access per environment, so the client environment
    // and the top-level config can disagree.
    clientFileAccess?: FileAccessConfig;
    topLevelFileAccess?: FileAccessConfig;
    ssr?: boolean;
    // Files each environment has transformed, or only resolved (a module
    // graph entry without a transform result).
    loadedFiles?: Record<string, string[]>;
    resolvedFiles?: Record<string, string[]>;
  } = {},
): {
  server: ViteDevServer;
  transformRequests: string[];
  middlewareHandlers: DevStackMiddleware[];
} {
  const transformRequests: string[] = [];
  const middlewareHandlers: DevStackMiddleware[] = [];
  const createServerEnvironment = (name: string) => ({
    pluginContainer: {
      async resolveId(id: string) {
        return { id: options.resolveId?.(id) ?? id };
      },
    },
    moduleGraph: {
      getModulesByFile(file: string) {
        if (options.loadedFiles?.[name]?.includes(file)) {
          return new Set([{ file, transformResult: { code: "", map: sourceMap } }]);
        }
        if (options.resolvedFiles?.[name]?.includes(file)) {
          return new Set([{ file, transformResult: null }]);
        }
        return undefined;
      },
    },
    async transformRequest(viteUrl: string) {
      transformRequests.push(`${name}:${viteUrl}`);
      return { map: sourceMap };
    },
  });
  const server = {
    environments: {
      client: {
        config: options.clientFileAccess ?? NON_STRICT_FILE_ACCESS,
        async transformRequest(viteUrl: string) {
          transformRequests.push(`client:${viteUrl}`);
          return { map: sourceMap };
        },
      },
      rsc: createServerEnvironment("rsc"),
      ...(options.ssr ? { ssr: createServerEnvironment("ssr") } : {}),
    },
    config: {
      root: options.root ?? "/repo/app",
      ...(options.topLevelFileAccess ?? NON_STRICT_FILE_ACCESS),
    },
    middlewares: {
      use(handler: DevStackMiddleware) {
        middlewareHandlers.push(handler);
      },
    },
  } as unknown as ViteDevServer;

  return { server, transformRequests, middlewareHandlers };
}

function mockStackTraceRequest(body: string): IncomingMessage {
  const stream = new PassThrough();
  const req = Object.assign(stream, {
    method: "POST",
    url: VINEXT_ORIGINAL_STACK_TRACE_ENDPOINT,
    headers: { host: "localhost:5173" },
  }) as unknown as IncomingMessage;

  queueMicrotask(() => {
    stream.end(body);
  });

  return req;
}

function mockResponse(): ServerResponse & {
  _body: string;
  _headers: Record<string, string>;
  _statusCode: number;
  done: Promise<void>;
} {
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const headers: Record<string, string> = {};
  let headersSent = false;
  const res = {
    statusCode: 200,
    get headersSent() {
      return headersSent;
    },
    _body: "",
    _headers: headers,
    _statusCode: 200,
    done,
    writeHead(status: number, hdrs?: Record<string, string>) {
      res.statusCode = status;
      res._statusCode = status;
      headersSent = true;
      if (hdrs) {
        for (const [key, value] of Object.entries(hdrs)) {
          headers[key.toLowerCase()] = value;
        }
      }
      return res;
    },
    end(data?: string | Buffer) {
      if (data !== undefined) {
        res._body = Buffer.isBuffer(data) ? data.toString("utf8") : data;
      }
      resolveDone();
      return res;
    },
  } as unknown as ServerResponse & {
    _body: string;
    _headers: Record<string, string>;
    _statusCode: number;
    done: Promise<void>;
  };

  return res;
}

describe("installDevStackSourcemapMiddleware", () => {
  it("returns 413 when the stack trace request body exceeds 1 MB", async () => {
    const { server, middlewareHandlers, transformRequests } = createServer();
    installDevStackSourcemapMiddleware(server);
    const middleware = middlewareHandlers[0];
    expect(middleware).toBeDefined();

    const req = mockStackTraceRequest(JSON.stringify({ stack: "x".repeat(1024 * 1024) }));
    const res = mockResponse();
    let nextCalled = false;

    middleware!(req, res, () => {
      nextCalled = true;
    });

    await res.done;

    expect(nextCalled).toBe(false);
    expect(res._statusCode).toBe(413);
    expect(JSON.parse(res._body)).toEqual({ error: "Payload Too Large" });
    expect(transformRequests).toEqual([]);
  });

  it("returns ignored frame metadata from the middleware response", async () => {
    const { server, middlewareHandlers } = createServer({
      sources: ["site-footer.tsx"],
      sourcesContent: [SITE_FOOTER_SOURCE],
      mappings: ";;;;;;;;AAKQ",
    });
    installDevStackSourcemapMiddleware(server);
    const middleware = middlewareHandlers[0];
    expect(middleware).toBeDefined();

    const req = mockStackTraceRequest(
      JSON.stringify({
        stack: [
          "Error: boom",
          "    at SiteFooter (/repo/app/app/_components/site-footer.tsx:9:8)",
          "    at render (/repo/app/node_modules/.vite/deps_ssr/react.js:1:2)",
        ].join("\n"),
      }),
    );
    const res = mockResponse();

    middleware!(req, res, () => {});
    await res.done;

    // pathToFileURL anchors a drive-less path to the current drive on Windows.
    const mappedFileUrl = pathToFileURL("/repo/app/app/_components/site-footer.tsx").href;
    expect(res._statusCode).toBe(200);
    expect(JSON.parse(res._body)).toEqual({
      stack: [
        "Error: boom",
        `    at SiteFooter (${mappedFileUrl}:6:9)`,
        "    at render (/repo/app/node_modules/.vite/deps_ssr/react.js:1:2)",
      ].join("\n"),
      ignoredFrames: [false, true],
      projectRoot: "/repo/app",
      codeFrame: {
        file: mappedFileUrl,
        line: 6,
        column: 9,
        methodName: "SiteFooter",
        lines: [
          { line: 4, text: "const before = true;", isErrorLine: false },
          { line: 5, text: "export function SiteFooter() {", isErrorLine: false },
          {
            line: 6,
            text: '  throw new Error("vinext is not ready yet. Stay tuned!");',
            isErrorLine: true,
          },
          { line: 7, text: "  return (", isErrorLine: false },
          { line: 8, text: '    <footer className="mt-auto">', isErrorLine: false },
          { line: 9, text: "      <div />", isErrorLine: false },
        ],
      },
    });
  });

  it("keeps ignored frame metadata aligned with unknown stack lines rendered by the overlay", async () => {
    const { server, middlewareHandlers } = createServer({
      sources: ["site-footer.tsx"],
      sourcesContent: [SITE_FOOTER_SOURCE],
      mappings: ";;;;;;;;AAKQ",
    });
    installDevStackSourcemapMiddleware(server);
    const middleware = middlewareHandlers[0];
    expect(middleware).toBeDefined();

    const req = mockStackTraceRequest(
      JSON.stringify({
        stack: [
          "Error: boom",
          "    at SiteFooter (/repo/app/app/_components/site-footer.tsx:9:8)",
          "Caused by: Error: nested",
          "    at render (/repo/app/node_modules/.vite/deps_ssr/react.js:1:2)",
        ].join("\n"),
      }),
    );
    const res = mockResponse();

    middleware!(req, res, () => {});
    await res.done;

    const mappedFileUrl = pathToFileURL("/repo/app/app/_components/site-footer.tsx").href;
    expect(res._statusCode).toBe(200);
    expect(JSON.parse(res._body)).toMatchObject({
      stack: [
        "Error: boom",
        `    at SiteFooter (${mappedFileUrl}:6:9)`,
        "Caused by: Error: nested",
        "    at render (/repo/app/node_modules/.vite/deps_ssr/react.js:1:2)",
      ].join("\n"),
      ignoredFrames: [false, false, true],
    });
  });
});

describe("decodeVlqSegment", () => {
  it("decodes base64 VLQ source-map segments", () => {
    expect(decodeVlqSegment("AAAA")).toEqual([0, 0, 0, 0]);
    expect(decodeVlqSegment("KACE")).toEqual([5, 0, 1, 2]);
    expect(decodeVlqSegment("GACD")).toEqual([3, 0, 1, -1]);
  });

  it("returns an empty segment for invalid VLQ characters", () => {
    expect(decodeVlqSegment("$")).toEqual([]);
  });
});

describe("originalPositionFor", () => {
  it("uses the nearest mapped segment at or before the generated column", () => {
    const sourceMap = {
      sources: ["source.tsx"],
      mappings: "AAAA,KACE,GACD",
    } satisfies SourceMapPayload;

    expect(originalPositionFor(sourceMap, 1, 1)).toEqual({
      source: "source.tsx",
      line: 1,
      column: 1,
    });
    expect(originalPositionFor(sourceMap, 1, 7)).toEqual({
      source: "source.tsx",
      line: 2,
      column: 3,
    });
    expect(originalPositionFor(sourceMap, 1, 9)).toEqual({
      source: "source.tsx",
      line: 3,
      column: 2,
    });
  });

  it("treats single-field generated-only segments as unmapped ranges", () => {
    const sourceMap = {
      sources: ["source.tsx"],
      mappings: "AAAA,KACE,C,GACD",
    } satisfies SourceMapPayload;

    expect(originalPositionFor(sourceMap, 1, 7)).toBeNull();
    expect(originalPositionFor(sourceMap, 1, 10)).toEqual({
      source: "source.tsx",
      line: 3,
      column: 2,
    });
  });

  it("resets generated columns per line while carrying original fields across lines", () => {
    const sourceMap = {
      sources: ["source.tsx"],
      mappings: "AAAA,KACE;AACA",
    } satisfies SourceMapPayload;

    expect(originalPositionFor(sourceMap, 2, 1)).toEqual({
      source: "source.tsx",
      line: 3,
      column: 3,
    });
  });
});

describe("mapStackLine", () => {
  const cases = [
    {
      name: "V8 paren frames",
      input: "    at onClick (http://localhost:5173/src/App.tsx?t=1:1:6)",
      expected: "    at onClick (http://localhost:5173/src/original.tsx:10:3)",
    },
    {
      name: "V8 bare frames",
      input: "    at http://localhost:5173/src/App.tsx?t=1:1:6",
      expected: "    at http://localhost:5173/src/original.tsx:10:3",
    },
    {
      name: "Moz frames",
      input: "onClick@http://localhost:5173/src/App.tsx?t=1:1:6",
      expected: "onClick@http://localhost:5173/src/original.tsx:10:3",
    },
  ];

  for (const { name, input, expected } of cases) {
    it(`maps ${name}`, async () => {
      const { server, transformRequests } = createServer();

      await expect(
        mapStackLineForTest(
          server,
          input,
          "localhost:5173",
          new Map<string, Promise<SourceMapPayload | null>>(),
        ),
      ).resolves.toBe(expected);
      expect(transformRequests).toEqual(["client:/src/App.tsx?t=1"]);
    });
  }

  it("leaves frames unchanged when the generated URL host does not match the request host", async () => {
    const { server, transformRequests } = createServer();
    const line = "    at onClick (http://evil.test/src/App.tsx?t=1:1:6)";

    await expect(
      mapStackLineForTest(
        server,
        line,
        "localhost:5173",
        new Map<string, Promise<SourceMapPayload | null>>(),
      ),
    ).resolves.toBe(line);
    expect(transformRequests).toEqual([]);
  });

  it("reports ignore-list metadata for source-map ignored sources", async () => {
    const { server, transformRequests } = createServer({
      sources: ["./original.tsx"],
      mappings: "AAAA,KASE",
      ignoreList: [0],
    });
    const line = "    at onClick (http://localhost:5173/src/App.tsx?t=1:1:6)";

    await expect(
      mapStackLineWithMetadata(
        server,
        line,
        "localhost:5173",
        new Map<string, Promise<SourceMapPayload | null>>(),
      ),
    ).resolves.toEqual({
      line: "    at onClick (http://localhost:5173/src/original.tsx:10:3)",
      isFrame: true,
      ignored: true,
    });
    expect(transformRequests).toEqual(["client:/src/App.tsx?t=1"]);
  });

  it("reports ignore-list metadata for unmapped dependency frames", async () => {
    const { server, transformRequests } = createServer();
    const line = "    at render (/repo/app/node_modules/.vite/deps_ssr/react.js:1:2)";

    await expect(
      mapStackLineWithMetadata(
        server,
        line,
        undefined,
        new Map<string, Promise<SourceMapPayload | null>>(),
      ),
    ).resolves.toEqual({
      line,
      isFrame: true,
      ignored: true,
    });
    expect(transformRequests).toEqual([]);
  });

  // V8 frames carry backslash paths only on Windows, where `toSlash` is active.
  it.runIf(process.platform === "win32")(
    "reports ignore-list metadata for unmapped Windows dependency frames",
    async () => {
      const { server, transformRequests } = createServer(undefined, { root: "C:\\repo\\app" });
      const line = "    at render (C:\\repo\\app\\node_modules\\react\\index.js:1:2)";

      await expect(
        mapStackLineWithMetadata(
          server,
          line,
          undefined,
          new Map<string, Promise<SourceMapPayload | null>>(),
        ),
      ).resolves.toEqual({
        line,
        isFrame: true,
        ignored: true,
      });
      expect(transformRequests).toEqual([]);
    },
  );

  it("does not ignore-list app frames by default", async () => {
    const { server, transformRequests } = createServer({
      sources: ["site-footer.tsx"],
      mappings: ";;;;;;;;AAKQ",
    });
    const line = "    at SiteFooter (/repo/app/app/_components/site-footer.tsx:9:8)";

    const mappedFileUrl = pathToFileURL("/repo/app/app/_components/site-footer.tsx").href;
    await expect(
      mapStackLineWithMetadata(
        server,
        line,
        undefined,
        new Map<string, Promise<SourceMapPayload | null>>(),
      ),
    ).resolves.toEqual({
      line: `    at SiteFooter (${mappedFileUrl}:6:9)`,
      isFrame: true,
      ignored: false,
    });
    expect(transformRequests).toEqual([
      `rsc:${canonical("/repo/app/app/_components/site-footer.tsx")}`,
    ]);
  });

  it("returns a code frame for the mapped app frame when source content is available", async () => {
    const { server, transformRequests } = createServer({
      sources: ["site-footer.tsx"],
      sourcesContent: [SITE_FOOTER_SOURCE],
      mappings: ";;;;;;;;AAKQ",
    });
    const line = "    at SiteFooter (/repo/app/app/_components/site-footer.tsx:9:8)";

    const mappedFileUrl = pathToFileURL("/repo/app/app/_components/site-footer.tsx").href;
    await expect(
      mapStackLineWithMetadata(
        server,
        line,
        undefined,
        new Map<string, Promise<SourceMapPayload | null>>(),
      ),
    ).resolves.toEqual({
      line: `    at SiteFooter (${mappedFileUrl}:6:9)`,
      isFrame: true,
      ignored: false,
      codeFrame: {
        file: mappedFileUrl,
        line: 6,
        column: 9,
        methodName: "SiteFooter",
        lines: [
          { line: 4, text: "const before = true;", isErrorLine: false },
          { line: 5, text: "export function SiteFooter() {", isErrorLine: false },
          {
            line: 6,
            text: '  throw new Error("vinext is not ready yet. Stay tuned!");',
            isErrorLine: true,
          },
          { line: 7, text: "  return (", isErrorLine: false },
          { line: 8, text: '    <footer className="mt-auto">', isErrorLine: false },
          { line: 9, text: "      <div />", isErrorLine: false },
        ],
      },
    });
    expect(transformRequests).toEqual([
      `rsc:${canonical("/repo/app/app/_components/site-footer.tsx")}`,
    ]);
  });

  it("maps local filesystem frames through the RSC environment source map", async () => {
    const { server, transformRequests } = createServer({
      sources: ["site-footer.tsx"],
      mappings: ";;;;;;;;AAKQ",
    });
    const line = "    at SiteFooter (/repo/app/app/_components/site-footer.tsx:9:8)";

    const mappedFileUrl = pathToFileURL("/repo/app/app/_components/site-footer.tsx").href;
    await expect(
      mapStackLineForTest(
        server,
        line,
        undefined,
        new Map<string, Promise<SourceMapPayload | null>>(),
      ),
    ).resolves.toBe(`    at SiteFooter (${mappedFileUrl}:6:9)`);
    expect(transformRequests).toEqual([
      `rsc:${canonical("/repo/app/app/_components/site-footer.tsx")}`,
    ]);
  });

  it("maps local filesystem frames through the environment that transformed the file", async () => {
    // rsc/ssr pre-transform static imports in dev, so transforming an
    // SSR-only module in the RSC environment would also transform its imports
    // there and could log spurious pre-transform errors.
    const footer = canonical("/repo/app/app/_components/site-footer.tsx");
    const { server, transformRequests } = createServer(
      { sources: ["site-footer.tsx"], mappings: ";;;;;;;;AAKQ" },
      { ssr: true, loadedFiles: { ssr: [footer] } },
    );
    const line = "    at SiteFooter (/repo/app/app/_components/site-footer.tsx:9:8)";

    const mappedFileUrl = pathToFileURL("/repo/app/app/_components/site-footer.tsx").href;
    await expect(
      mapStackLineForTest(
        server,
        line,
        undefined,
        new Map<string, Promise<SourceMapPayload | null>>(),
      ),
    ).resolves.toBe(`    at SiteFooter (${mappedFileUrl}:6:9)`);
    expect(transformRequests).toEqual([`ssr:${footer}`]);
  });

  it("does not treat a resolved but untransformed module as transformed", async () => {
    // Vite adds a module graph entry as soon as an import resolves, so the RSC
    // graph can know an SSR-only file it never transformed.
    const footer = canonical("/repo/app/app/_components/site-footer.tsx");
    const { server, transformRequests } = createServer(
      { sources: ["site-footer.tsx"], mappings: ";;;;;;;;AAKQ" },
      { ssr: true, loadedFiles: { ssr: [footer] }, resolvedFiles: { rsc: [footer] } },
    );
    const line = "    at SiteFooter (/repo/app/app/_components/site-footer.tsx:9:8)";

    const mappedFileUrl = pathToFileURL("/repo/app/app/_components/site-footer.tsx").href;
    await expect(
      mapStackLineForTest(
        server,
        line,
        undefined,
        new Map<string, Promise<SourceMapPayload | null>>(),
      ),
    ).resolves.toBe(`    at SiteFooter (${mappedFileUrl}:6:9)`);
    expect(transformRequests).toEqual([`ssr:${footer}`]);
  });

  it("falls back to the other server environments when the transforming one has no source map", async () => {
    const footer = canonical("/repo/app/app/_components/site-footer.tsx");
    const { server, transformRequests } = createServer(null, {
      ssr: true,
      loadedFiles: { ssr: [footer] },
    });
    const line = "    at SiteFooter (/repo/app/app/_components/site-footer.tsx:9:8)";

    await expect(
      mapStackLineForTest(
        server,
        line,
        undefined,
        new Map<string, Promise<SourceMapPayload | null>>(),
      ),
    ).resolves.toBe(line);
    expect(transformRequests).toEqual([`ssr:${footer}`, `rsc:${footer}`]);
  });

  // V8 frames carry backslash paths only on Windows, where `toSlash` is active.
  it.runIf(process.platform === "win32")(
    "recognizes Windows local filesystem frames under the project root",
    async () => {
      const { server, transformRequests } = createServer(null, { root: "C:\\repo\\app" });
      const line = "    at SiteFooter (C:\\repo\\app\\app\\_components\\site-footer.tsx:9:8)";

      await expect(
        mapStackLineForTest(
          server,
          line,
          undefined,
          new Map<string, Promise<SourceMapPayload | null>>(),
        ),
      ).resolves.toBe(line);
      expect(transformRequests).toEqual(["rsc:C:/repo/app/app/_components/site-footer.tsx"]);
    },
  );

  it("leaves local filesystem frames unchanged when no server source map is available", async () => {
    const { server, transformRequests } = createServer(null);
    const line = "    at SiteFooter (/repo/app/app/_components/site-footer.tsx:9:8)";

    await expect(
      mapStackLineForTest(
        server,
        line,
        undefined,
        new Map<string, Promise<SourceMapPayload | null>>(),
      ),
    ).resolves.toBe(line);
    expect(transformRequests).toEqual([
      `rsc:${canonical("/repo/app/app/_components/site-footer.tsx")}`,
    ]);
  });

  it("does not server-transform local filesystem frames that traverse out of the project root", async () => {
    const { server, transformRequests } = createServer();

    await mapStackLineForTest(
      server,
      "    at secret (/repo/app/../outside/secret.js:1:1)",
      undefined,
      new Map<string, Promise<SourceMapPayload | null>>(),
    );
    // Only the client environment, which keeps Vite's server.fs checks, sees it.
    expect(transformRequests).toEqual(["client:/repo/outside/secret.js"]);
  });

  it("server-transforms the same local filesystem frame id whose resolution was checked", async () => {
    // transformRequest resolves its argument again. Passing it the already
    // resolved id would resolve a second alias hop (b.js -> denied.js) that
    // was never checked against server.fs.
    const aliases: Record<string, string> = {
      "/repo/app/a.js": "/repo/app/b.js",
      "/repo/app/b.js": "/repo/app/denied.js",
    };
    const { server, transformRequests } = createServer(SOURCE_MAP, {
      resolveId: (id) => aliases[id] ?? id,
    });

    await mapStackLineForTest(
      server,
      "    at aliased (/repo/app/a.js:1:1)",
      undefined,
      new Map<string, Promise<SourceMapPayload | null>>(),
    );
    expect(transformRequests).toEqual([`rsc:${canonical("/repo/app/a.js")}`]);
  });

  it("server-transforms a local filesystem frame that the client environment allows", async () => {
    // Vite 8.4 keeps safe module paths per environment. The mapped frame goes
    // to the browser, so the client environment's file access decides, even
    // when the top-level config would refuse the file.
    const file = canonical("/repo/app/app/_components/site-footer.tsx");
    const { server, transformRequests } = createServer(SOURCE_MAP, {
      clientFileAccess: strictFileAccess([file]),
      topLevelFileAccess: strictFileAccess(),
    });

    await mapStackLineForTest(
      server,
      "    at SiteFooter (/repo/app/app/_components/site-footer.tsx:9:8)",
      undefined,
      new Map<string, Promise<SourceMapPayload | null>>(),
    );
    expect(transformRequests).toEqual([`rsc:${file}`]);
  });

  it("does not server-transform a local filesystem frame that only the top-level config allows", async () => {
    const file = canonical("/repo/app/app/_components/site-footer.tsx");
    const { server, transformRequests } = createServer(SOURCE_MAP, {
      clientFileAccess: strictFileAccess(),
      topLevelFileAccess: strictFileAccess([file]),
    });

    await mapStackLineForTest(
      server,
      "    at SiteFooter (/repo/app/app/_components/site-footer.tsx:9:8)",
      undefined,
      new Map<string, Promise<SourceMapPayload | null>>(),
    );
    expect(transformRequests).toEqual([]);
  });

  it("does not server-transform local filesystem frames that resolve to virtual modules", async () => {
    // e.g. vinext resolves `<root>/virtual:vinext-rsc-entry` to its generated
    // RSC entry, whose source embeds dev-only secrets.
    const { server, transformRequests } = createServer(SOURCE_MAP, {
      resolveId: (id) =>
        id.endsWith("/virtual:vinext-rsc-entry") ? "\0virtual:vinext-rsc-entry" : id,
    });
    const line = "    at entry (/repo/app/virtual:vinext-rsc-entry:960:1)";

    await expect(
      mapStackLineForTest(
        server,
        line,
        undefined,
        new Map<string, Promise<SourceMapPayload | null>>(),
      ),
    ).resolves.toBe(line);
    expect(transformRequests).toEqual([]);
  });

  it("maps React Server component frame URLs through the RSC environment source map", async () => {
    // A drive-less file URL (file:///repo/...) is invalid on Windows, so build
    // the fixture URL and matching root via pathToFileURL: they carry the
    // current drive there (file:///E:/repo/...) and stay POSIX elsewhere.
    const footerUrl = pathToFileURL("/repo/app/app/_components/site-footer.tsx").href;
    const root = fileURLToPath(pathToFileURL("/repo/app").href);
    const { server, transformRequests } = createServer(
      { sources: ["site-footer.tsx"], mappings: ";;;;;;;;AAKQ" },
      { root },
    );
    const line = `    at SiteFooter (about://React/Server/${footerUrl}?9:9:8)`;

    await expect(
      mapStackLineForTest(
        server,
        line,
        undefined,
        new Map<string, Promise<SourceMapPayload | null>>(),
      ),
    ).resolves.toBe(`    at SiteFooter (${footerUrl}:6:9)`);
    expect(transformRequests).toEqual([`rsc:${canonical(fileURLToPath(footerUrl))}`]);
  });

  it("decodes file URLs before asking Vite for a server source map", async () => {
    const footerUrl = pathToFileURL("/repo/app/app/_components/site footer.tsx").href;
    const root = fileURLToPath(pathToFileURL("/repo/app").href);
    const { server, transformRequests } = createServer(
      { sources: ["site footer.tsx"], mappings: ";;;;;;;;AAKQ" },
      { root },
    );
    const line = `    at SiteFooter (about://React/Server/${footerUrl}?9:9:8)`;

    await expect(
      mapStackLineForTest(
        server,
        line,
        undefined,
        new Map<string, Promise<SourceMapPayload | null>>(),
      ),
    ).resolves.toBe(`    at SiteFooter (${footerUrl}:6:9)`);
    expect(transformRequests).toEqual([`rsc:${canonical(fileURLToPath(footerUrl))}`]);
  });
});

describe("resolveSourceFile", () => {
  it("resolves relative sources against the generated URL", () => {
    expect(
      resolveSourceFile(
        "./original.tsx",
        { sources: [], mappings: "AAAA" },
        new URL("http://localhost:5173/src/App.tsx?t=1"),
      ),
    ).toBe("http://localhost:5173/src/original.tsx");
  });

  it("resolves sourceRoot before source paths", () => {
    expect(
      resolveSourceFile(
        "src/page.tsx",
        { sources: [], sourceRoot: "file:///repo/app", mappings: "AAAA" },
        new URL("http://localhost:5173/generated/chunk.js"),
      ),
    ).toBe("file:///repo/app/src/page.tsx");
  });
});
