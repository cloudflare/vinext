import { describe, expect, it } from "vite-plus/test";
import {
  createOutputRootExternalsPlugin,
  OutputRootExternals,
  rewriteOutputRootExternals,
} from "../packages/vinext/src/build/output-root-externals.js";

const targets = new Map([
  ["virtual:vinext-cacheability-manifest", "__vinext_cacheability_manifest.js"],
  ["virtual:vinext-pregenerated-concrete-paths", "__vinext_pregenerated_concrete_paths.js"],
]);

describe("rewriteOutputRootExternals", () => {
  it("points root chunk imports at sibling files", () => {
    const result = rewriteOutputRootExternals(
      'import m from "virtual:vinext-cacheability-manifest";\nimport "virtual:vinext-pregenerated-concrete-paths";\n',
      "index.js",
      targets,
    );
    expect(result?.code).toBe(
      'import m from "./__vinext_cacheability_manifest.js";\nimport "./__vinext_pregenerated_concrete_paths.js";\n',
    );
  });

  it("points nested chunk imports back to the output root", () => {
    // Rolldown can turn index.js into a facade and move the RSC entry into a
    // shared chunk such as _next/static/worker-entry-[hash].js.
    const result = rewriteOutputRootExternals(
      "import m from 'virtual:vinext-cacheability-manifest';",
      "_next/static/worker-entry-abc123.js",
      targets,
    );
    expect(result?.code).toBe("import m from '../../__vinext_cacheability_manifest.js';");
    expect(result?.map.mappings).not.toBe("");
  });

  it("resolves targets outside the output root", () => {
    const result = rewriteOutputRootExternals(
      'import a from "virtual:vinext-pages-client-assets";',
      "chunks/page.js",
      new Map([["virtual:vinext-pages-client-assets", "../vinext-client-assets.js"]]),
    );
    expect(result?.code).toBe('import a from "../../vinext-client-assets.js";');
  });

  it("leaves chunks without the externals untouched", () => {
    expect(
      rewriteOutputRootExternals(
        'const id = "\\0virtual:vinext-cacheability-manifest-other";',
        "index.js",
        targets,
      ),
    ).toBeNull();
    expect(rewriteOutputRootExternals("export {};", "index.js", targets)).toBeNull();
  });
});

describe("createOutputRootExternalsPlugin", () => {
  type RenderChunk = (
    this: { environment: { name: string; mode: string } },
    code: string,
    chunk: { fileName: string },
  ) => { code: string; map: { mappings: string } } | null;

  it("rewrites every registered external of a chunk in one pass", () => {
    // Each plugin used to rewrite its own external, building one sourcemap
    // per plugin over the whole chunk; one pass builds one.
    const externals = new OutputRootExternals();
    externals.add(targets);
    externals.add(
      new Map([["virtual:vinext-action-owner-manifest", "__vinext_action_owner_manifest.js"]]),
    );
    externals.setEnvironment(
      "ssr",
      new Map([["virtual:vinext-pages-client-assets", "../vinext-client-assets.js"]]),
    );
    const renderChunk = createOutputRootExternalsPlugin(externals).renderChunk as RenderChunk;
    const code = [
      'import m from "virtual:vinext-cacheability-manifest";',
      'import a from "virtual:vinext-action-owner-manifest";',
      'import c from "virtual:vinext-pages-client-assets";',
      "",
    ].join("\n");

    const ssr = renderChunk.call({ environment: { name: "ssr", mode: "build" } }, code, {
      fileName: "chunks/page.js",
    });
    expect(ssr?.code).toBe(
      [
        'import m from "../__vinext_cacheability_manifest.js";',
        'import a from "../__vinext_action_owner_manifest.js";',
        'import c from "../../vinext-client-assets.js";',
        "",
      ].join("\n"),
    );
    expect(ssr?.map.mappings).not.toBe("");

    // Another environment's chunks keep the client assets import external.
    const rsc = renderChunk.call({ environment: { name: "rsc", mode: "build" } }, code, {
      fileName: "index.js",
    });
    expect(rsc?.code).toBe(
      [
        'import m from "./__vinext_cacheability_manifest.js";',
        'import a from "./__vinext_action_owner_manifest.js";',
        'import c from "virtual:vinext-pages-client-assets";',
        "",
      ].join("\n"),
    );
  });

  it("returns null for a chunk without registered externals", () => {
    const externals = new OutputRootExternals();
    externals.add(targets);
    const renderChunk = createOutputRootExternalsPlugin(externals).renderChunk as RenderChunk;
    expect(
      renderChunk.call({ environment: { name: "client", mode: "build" } }, "export {};", {
        fileName: "index.js",
      }),
    ).toBeNull();
  });
});
