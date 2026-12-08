/**
 * Imports between client chunks carry the deployment query (#3437).
 *
 * Next.js 16 with a `deploymentId` requests every `/_next/static` file with
 * `?dpl=<id>`, dynamic imports included:
 * https://github.com/vercel/next.js/blob/v16.4.6/test/production/deployment-id-handling/deployment-id-handling.test.ts
 * vinext's chunks are native ES modules keyed by full URL, so the query the
 * server puts on script tags must also be on every import between chunks.
 */
import { describe, expect, it } from "vite-plus/test";
import {
  appendDeploymentIdToChunkImports,
  createDeploymentIdChunkImportsPlugin,
} from "../packages/vinext/src/plugins/deployment-id-chunk-imports.js";

const chunk = (
  fileName: string,
  imports: string[] = [],
  dynamicImports: string[] = [],
): { fileName: string; imports: string[]; dynamicImports: string[] } => ({
  fileName,
  imports,
  dynamicImports,
});

describe("appendDeploymentIdToChunkImports", () => {
  it("versions static, re-exported and dynamic imports of chunks", () => {
    const code = [
      'import { a } from "./shared-abc.js";',
      "export { b } from './other-def.js';",
      "const lazy = () => import(`./lazy-ghi.js`);",
    ].join("\n");
    const output = appendDeploymentIdToChunkImports(
      code,
      chunk(
        "_next/static/chunks/entry.js",
        ["_next/static/chunks/shared-abc.js", "_next/static/chunks/other-def.js"],
        ["_next/static/chunks/lazy-ghi.js"],
      ),
      "dpl_123",
    );

    expect(output?.toString()).toBe(
      [
        'import { a } from "./shared-abc.js?dpl=dpl_123";',
        "export { b } from './other-def.js?dpl=dpl_123';",
        "const lazy = () => import(`./lazy-ghi.js?dpl=dpl_123`);",
      ].join("\n"),
    );
  });

  it("resolves specifiers of chunks in other directories", () => {
    const code = 'import "../framework-abc.js";\nimport "./pages/index-def.js";';
    const output = appendDeploymentIdToChunkImports(
      code,
      chunk("_next/static/chunks/entry.js", [
        "_next/static/framework-abc.js",
        "_next/static/chunks/pages/index-def.js",
      ]),
      "dpl_123",
    );

    expect(output?.toString()).toBe(
      'import "../framework-abc.js?dpl=dpl_123";\nimport "./pages/index-def.js?dpl=dpl_123";',
    );
  });

  it("versions every occurrence of a chunk the code names more than once", () => {
    const code = 'import "./shared-abc.js";\nimport("./shared-abc.js");';
    const output = appendDeploymentIdToChunkImports(
      code,
      chunk(
        "_next/static/entry.js",
        ["_next/static/shared-abc.js"],
        ["_next/static/shared-abc.js"],
      ),
      "dpl_123",
    );

    expect(output?.toString()).toBe(
      'import "./shared-abc.js?dpl=dpl_123";\nimport("./shared-abc.js?dpl=dpl_123");',
    );
  });

  it("leaves strings that only contain a chunk name, and non-JavaScript imports, alone", () => {
    const code = [
      'import "./shared-abc.js";',
      'const label = "see ./shared-abc.js here";',
      'const url = "./shared-abc.jsx";',
    ].join("\n");
    const output = appendDeploymentIdToChunkImports(
      code,
      chunk("_next/static/entry.js", ["_next/static/shared-abc.js", "_next/static/style.css"]),
      "dpl_123",
    );

    expect(output?.toString()).toBe(
      [
        'import "./shared-abc.js?dpl=dpl_123";',
        'const label = "see ./shared-abc.js here";',
        'const url = "./shared-abc.jsx";',
      ].join("\n"),
    );
  });

  it("returns null for a chunk that imports no other chunk", () => {
    expect(
      appendDeploymentIdToChunkImports("export const a = 1;", chunk("_next/static/a.js"), "dpl_1"),
    ).toBeNull();
  });
});

describe("createDeploymentIdChunkImportsPlugin in web worker bundles", () => {
  type RenderChunk = (
    this: { environment?: unknown },
    code: string,
    chunk: { fileName: string; imports: string[]; dynamicImports: string[] },
  ) => { code: string } | null;

  // test/e2e/app-dir/worker "should support web workers with dynamic
  // imports": the worker's own dynamic import loads a `/_next/static` chunk,
  // which Next.js requests with `?dpl=`. A worker bundle's plugin context has
  // no client environment.
  it("versions a worker chunk's dynamic imports", () => {
    const plugin = createDeploymentIdChunkImportsPlugin(() => "dpl_1", { worker: true });
    const renderChunk = plugin.renderChunk as unknown as RenderChunk;
    const result = renderChunk.call(
      {},
      'import("./worker-dep-abc.js");',
      chunk("_next/static/worker-abc.js", [], ["_next/static/worker-dep-abc.js"]),
    );
    expect(result?.code).toBe('import("./worker-dep-abc.js?dpl=dpl_1");');
  });

  it("still skips server environments outside worker bundles", () => {
    const plugin = createDeploymentIdChunkImportsPlugin(() => "dpl_1");
    const renderChunk = plugin.renderChunk as unknown as RenderChunk;
    expect(
      renderChunk.call(
        { environment: { config: { consumer: "server" } } },
        'import("./a.js");',
        chunk("a/entry.js", [], ["a/a.js"]),
      ),
    ).toBeNull();
  });
});
