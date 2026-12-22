// Ported from Next.js: test/e2e/app-dir/turbopack-resolve-alias-false/turbopack-resolve-alias-false.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/turbopack-resolve-alias-false/turbopack-resolve-alias-false.test.ts
//
// Aliasing a module to `false` in `turbopack.resolveAlias` (or webpack
// `resolve.alias`) resolves every import of it to an empty module. The fixture
// aliases `some-lib`, which is not installed, to `false`. Expectations follow
// Turbopack (the parity target): namespace `{}`, named `undefined`, default
// `undefined`, dynamic `import()` `{}`, `require()` `{}`. The upstream test
// covers route handlers. The fixture adds:
// - `/api/reexport`: re-exports, including a local export of an import;
// - `/api/hoisting` and `/api/cycle`: reads before the importing module's body
//   runs, above the import declarations and from a module cycle;
// - `/api/escaped`: an escaped specifier;
// - `/api/subpath`: a query on an aliased specifier, which is aliased too, and
//   a subpath of an aliased package, which resolves as usual, and a `#optional`
//   package-internal specifier aliased to `false`, and a key with a query of
//   its own (`partly-aliased-lib/sub?query`), which matches nothing;
// - `/api/overlap`: a `false` alias for `overlap-lib/sub` declared after a
//   string alias for `overlap-lib`;
// - `/client`: the same imports in a client component, a dependency
//   pre-bundled for the browser (with an escaped specifier, also after a
//   comment) and a worker;
// - `app/alias.css`: a stylesheet's `@import` of the aliased module, also with a
//   hash;
// - `lib/assignment.js`: assignments to the imported bindings;
// - `/api/source-phase`: a source-phase import;
// - `overridden-lib`: a `false` alias a user Vite alias overrides;
// - `/api/per-compiler` and `/client`: webpack aliases set to `false` for one
//   compiler only (`isServer`), which vinext ignores;
// - `#optional?query`: a package-internal specifier is aliased only exactly;
// - `/api/uri`: a URI specifier (`optional-uri:other?raw`) is aliased only
//   exactly, its query included;
// - `/api/data-uri`: a data URI specifier of another protocol
//   (`optional-uri:text/plain,empty`) is aliased by its `data:` key;
// - `/api/mdx`: imports in MDX, which the production build compiles with a
//   user MDX plugin listed after vinext().

import fs from "node:fs/promises";
import type { Server } from "node:http";
import path from "node:path";
import mdx from "@mdx-js/rollup";
import { isRunnableDevEnvironment, type ViteDevServer } from "vite-plus";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  falseAliasEntry,
  falseAliasFind,
} from "../packages/vinext/src/plugins/resolve-alias-false.js";
import { buildAppFixture, fetchHtml, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-resolve-alias-false");

const CLIENT_VALUES = {
  namespaceImport: {},
  namedImportIsUndefined: true,
  defaultImportIsUndefined: true,
};

const REEXPORT_VALUES = {
  namespaceExport: {},
  namedExportIsUndefined: true,
  otherExportIsUndefined: true,
  defaultExportIsUndefined: true,
  localReexportIsUndefined: true,
};

// `partly-aliased-lib` is installed and aliased to `false`. Only the exact
// specifier is aliased, as Turbopack's `AliasPattern::Exact`
// (turbopack-core/src/resolve/alias_map.rs) matches it. Turbopack matches the
// request's path without its query (`Request::request_pattern`,
// turbopack-core/src/resolve/parse.rs), so `?query` is aliased too.
const SUBPATH_VALUES = {
  root: {},
  queried: {},
  queriedNamedIsUndefined: true,
  subValue: "from-subpath",
  // A key with a query of its own never matches: a module request's path ends
  // at its first `?` or `#` (`split_off_query_fragment`).
  queriedSubValue: "from-subpath",
  internalNamedIsUndefined: true,
};

// `overlap-lib` is aliased to a directory, and `overlap-lib/sub`, declared
// after it, to `false`. Turbopack's keys are exact, so the string alias doesn't
// match `overlap-lib/sub`, and the `false` alias does.
const OVERLAP_VALUES = {
  overlapValue: "from-overlap-root",
  sub: {},
  subValueIsUndefined: true,
};

// The webpack hook aliases `per-compiler-lib/client` to `false` for the client
// compiler only, and `per-compiler-lib/server` for the server compiler only.
// vinext's `resolve.alias` is shared by every environment, so it ignores a
// `false` alias set for one compiler only rather than applying it to both.
const PER_COMPILER_VALUES = {
  clientFalseValue: "per-compiler-client-module",
  serverFalseValue: "per-compiler-server-module",
};

const EMPTY_ALIAS_MODULE_ID = "\0vinext:empty-alias-module";

// Rolldown links a source-phase import to the module's `default` export.
const SOURCE_PHASE_VALUES = { sourceImportIsUndefined: true };

const HOISTING_VALUES = {
  namedImportIsUndefined: true,
  defaultImportIsUndefined: true,
};

async function getJson(baseUrl: string, pathname: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${baseUrl}${pathname}`);
  const body = await res.text();
  expect(res.status, body.slice(0, 500)).toBe(200);
  return JSON.parse(body) as Record<string, unknown>;
}

/**
 * The values the `/client` page rendered during SSR into `<pre id>`: the
 * client component's own imports (`client-values`), or those of the
 * `optional-dep-user` dependency it imports (`dependency-values`).
 */
async function getClientValues(
  baseUrl: string,
  id: "client-values" | "dependency-values" | "per-compiler-values" = "client-values",
): Promise<unknown> {
  const { res, html } = await fetchHtml(baseUrl, "/client");
  expect(res.status, html.slice(0, 500)).toBe(200);
  const rendered = new RegExp(`<pre id="${id}">([^<]*)</pre>`).exec(html)?.[1];
  expect(rendered).toBeDefined();
  return JSON.parse((rendered ?? "").replaceAll("&quot;", '"'));
}

describe("resolve-alias-false alias entry", () => {
  it("rewrites a specifier to a target path containing replacement tokens", () => {
    // Vite applies a RegExp find as `importee.replace(find, replacement)`, so
    // the replacement's `$&`, `$\`` and `$'` would insert parts of the
    // specifier. vinext's install path, and so the target, may contain them.
    const target = "/tmp/$&/$`/$'/$1/node_modules/vinext/dist/plugins/empty-alias-module.css";
    const { find, replacement } = falseAliasEntry("some-lib", target);
    expect("some-lib".replace(find, replacement)).toBe(target);
    expect("some-lib?raw".replace(find, replacement)).toBe(target);
  });
});

describe("resolve-alias-false (dev)", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appRouter: true }));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  describe("ESM static imports", () => {
    it("resolves namespace import (import * as ns) to {}", async () => {
      const response = await getJson(baseUrl, "/api/esm");
      expect(response.namespaceImport).toEqual({});
    });

    it("resolves named import (import { foo }) to undefined", async () => {
      const response = await getJson(baseUrl, "/api/esm");
      expect(response.namedImportIsUndefined).toBe(true);
    });

    it("uses Turbopack default import interop", async () => {
      const response = await getJson(baseUrl, "/api/esm");
      expect(response.defaultImportIsUndefined).toBe(true);
    });
  });

  describe("dynamic import()", () => {
    it("uses Turbopack dynamic import interop", async () => {
      const response = await getJson(baseUrl, "/api/dynamic");
      expect(response.dynamicImport).toEqual({});
    });
  });

  describe("CommonJS require()", () => {
    it("resolves require() to {}", async () => {
      const response = await getJson(baseUrl, "/api/cjs");
      expect(response.required).toEqual({});
    });
  });

  describe("re-exports", () => {
    it("re-exports named bindings as undefined and the namespace as {}", async () => {
      expect(await getJson(baseUrl, "/api/reexport")).toEqual(REEXPORT_VALUES);
    });
  });

  describe("subpaths", () => {
    it("aliases the exact specifier with or without a query, and not a subpath", async () => {
      expect(await getJson(baseUrl, "/api/subpath")).toEqual(SUBPATH_VALUES);
    });

    it("never matches a key with a query or hash of its own", async () => {
      const importer = path.join(FIXTURE_DIR, "app/api/subpath/route.js");
      const resolve = async (id: string) =>
        (await server.environments.rsc.pluginContainer.resolveId(id, importer))?.id ?? null;
      expect(await resolve("partly-aliased-lib/sub?query")).toMatch(
        /\/partly-aliased-lib\/sub\.js\?query$/,
      );
      expect(await resolve("partly-aliased-lib/sub#fragment")).not.toBe(EMPTY_ALIAS_MODULE_ID);
    });

    it("matches a false alias ahead of an earlier string alias of its parent", async () => {
      expect(await getJson(baseUrl, "/api/overlap")).toEqual(OVERLAP_VALUES);
    });
  });

  describe("package-internal specifiers", () => {
    it("aliases a package-internal specifier only exactly", async () => {
      // Turbopack keeps a `#` request whole as its path
      // (`Request::PackageInternal`, turbopack-core/src/resolve/parse.rs), so
      // the exact `#optional` key doesn't match it with a query or fragment.
      // The fixture has no `imports` field, so those stay unresolved.
      const importer = path.join(FIXTURE_DIR, "app/api/subpath/route.js");
      const resolve = async (id: string) =>
        (await server.environments.rsc.pluginContainer.resolveId(id, importer))?.id ?? null;
      expect(await resolve("#optional")).toBe(EMPTY_ALIAS_MODULE_ID);
      expect(await resolve("#optional?query")).toBeNull();
      expect(await resolve("#optional#fragment")).toBeNull();
    });

    it("aliases the empty key only exactly", async () => {
      // Turbopack parses the empty request as `Request::Empty`, a request that
      // starts with `#` as `Request::PackageInternal` and one that starts with
      // `?` as `Request::Unknown`, so the empty key matches only the empty
      // request (`AliasMap::test_empty`, turbopack-core/src/resolve/alias_map.rs).
      const importer = path.join(FIXTURE_DIR, "app/api/subpath/route.js");
      const resolve = async (id: string) =>
        (await server.environments.rsc.pluginContainer.resolveId(id, importer))?.id ?? null;
      expect(await resolve("")).toBe(EMPTY_ALIAS_MODULE_ID);
      expect(await resolve("#unaliased")).toBeNull();
      // Vite's own resolver rejects an unaliased `?raw` request, so check the
      // alias find for it.
      expect(falseAliasFind("").test("")).toBe(true);
      expect(falseAliasFind("").test("?raw")).toBe(false);
      expect(falseAliasFind("").test("#optional")).toBe(false);
    });
  });

  describe("URI specifiers", () => {
    it("aliases a URI specifier only exactly, query included", async () => {
      // Turbopack keeps a URI request whole as its path (`Request::Uri`,
      // turbopack-core/src/resolve/parse.rs), so a key matches it only
      // exactly. A query that makes a request a URI (`?a:b`) does too.
      const importer = path.join(FIXTURE_DIR, "app/api/uri/route.js");
      const resolve = async (id: string) =>
        (await server.environments.rsc.pluginContainer.resolveId(id, importer))?.id ?? null;
      expect(await resolve("optional-uri:lib")).toBe(EMPTY_ALIAS_MODULE_ID);
      expect(await resolve("optional-uri:lib?query")).not.toBe(EMPTY_ALIAS_MODULE_ID);
      expect(await resolve("optional-uri:lib#fragment")).not.toBe(EMPTY_ALIAS_MODULE_ID);
      expect(await resolve("optional-uri:other?raw")).toBe(EMPTY_ALIAS_MODULE_ID);
      expect(await resolve("optional-uri:other")).not.toBe(EMPTY_ALIAS_MODULE_ID);
      expect(await resolve("partly-aliased-lib?query")).toBe(EMPTY_ALIAS_MODULE_ID);
      expect(await resolve("partly-aliased-lib?a:b")).not.toBe(EMPTY_ALIAS_MODULE_ID);
    });

    it("resolves named and default imports of a URI key with a query", async () => {
      expect(await getJson(baseUrl, "/api/uri")).toEqual(CLIENT_VALUES);
    });

    it("matches a data URI request on `data:` and its remainder", async () => {
      // Turbopack parses a URI request whose remainder is a data URI's as
      // `Request::DataUri`, whose pattern is `data:` and that remainder
      // (`request_pattern` and `stringify_data_uri`,
      // turbopack-core/src/resolve/parse.rs). So a `data:` key matches the
      // remainder under any protocol, and another protocol's key matches
      // nothing.
      const importer = path.join(FIXTURE_DIR, "app/api/data-uri/route.js");
      const resolve = async (id: string) =>
        (await server.environments.rsc.pluginContainer.resolveId(id, importer))?.id ?? null;
      expect(await resolve("data:text/plain,empty")).toBe(EMPTY_ALIAS_MODULE_ID);
      expect(await resolve("optional-uri:text/plain,empty")).toBe(EMPTY_ALIAS_MODULE_ID);
      expect(await resolve("optional-uri:text/plain,raw")).not.toBe(EMPTY_ALIAS_MODULE_ID);
      expect(falseAliasFind("data:text/plain,empty").test("x:text/plain,empty")).toBe(true);
      expect(falseAliasFind("data:text/plain,empty").test("#x:text/plain,empty")).toBe(false);
      expect(falseAliasFind("data:text/plain,empty").test("data:text/plain,empty?q")).toBe(false);
      expect(falseAliasFind("data:/x,y").test("C:/x,y")).toBe(false);
      expect(falseAliasFind("data:/x,y").test("cd:/x,y")).toBe(true);
      expect(
        falseAliasFind("optional-uri:text/plain,raw").test("optional-uri:text/plain,raw"),
      ).toBe(false);
      // A remainder that isn't a data URI's keeps the request a `Request::Uri`.
      expect(falseAliasFind("optional-uri:lib").test("optional-uri:lib")).toBe(true);
      // A request that starts with `?` is a URI too when it matches `URI_PATH`,
      // which Turbopack checks before falling back to `Request::Unknown`. So a
      // `?proto:,x` request is a data URI: a `data:,x` key matches it, and a
      // literal `?proto:,x` key doesn't.
      expect(falseAliasFind("data:,x").test("?proto:,x")).toBe(true);
      expect(falseAliasFind("?proto:,x").test("?proto:,x")).toBe(false);
      expect(falseAliasFind("?proto:lib").test("?proto:lib")).toBe(true);
      expect(falseAliasFind("?raw").test("?raw")).toBe(true);
    });

    it("resolves named and default imports of a data URI of another protocol", async () => {
      expect(await getJson(baseUrl, "/api/data-uri")).toEqual(CLIENT_VALUES);
    });
  });

  describe("per-compiler webpack aliases", () => {
    it("ignores a false alias set for one compiler only in route handlers and SSR", async () => {
      expect(await getJson(baseUrl, "/api/per-compiler")).toEqual(PER_COMPILER_VALUES);
      expect(await getClientValues(baseUrl, "per-compiler-values")).toEqual(PER_COMPILER_VALUES);
    });

    it("ignores a false alias set for one compiler only in the browser", async () => {
      const importer = path.join(FIXTURE_DIR, "app/client/per-compiler.tsx");
      for (const name of ["client", "server"]) {
        const resolved = await server.environments.client.pluginContainer.resolveId(
          `per-compiler-lib/${name}`,
          importer,
        );
        // The browser's copy may be pre-bundled (`deps/per-compiler-lib_client.js`).
        expect(resolved?.id).toMatch(new RegExp(`/per-compiler-lib[/_]${name}\\.js(?:\\?|$)`));
      }
    });
  });

  describe("hoisting", () => {
    it("reads imported bindings as undefined above their import declarations", async () => {
      expect(await getJson(baseUrl, "/api/hoisting")).toEqual(HOISTING_VALUES);
    });

    it("reads imported bindings as undefined from a module cycle", async () => {
      expect(await getJson(baseUrl, "/api/cycle")).toEqual(HOISTING_VALUES);
    });
  });

  describe("escaped specifier", () => {
    it("resolves a specifier spelled with an escape to the empty module", async () => {
      expect(await getJson(baseUrl, "/api/escaped")).toEqual(CLIENT_VALUES);
    });
  });

  describe("client component", () => {
    it("server-renders the empty module's values", async () => {
      expect(await getClientValues(baseUrl)).toEqual(CLIENT_VALUES);
    });

    it("server-renders a dependency's imports of the aliased module", async () => {
      expect(await getClientValues(baseUrl, "dependency-values")).toEqual(CLIENT_VALUES);
    });

    it("pre-bundles a dependency that imports the aliased module for the browser", async () => {
      // Vite's dependency optimizer bundles `optional-dep-user` with its own
      // Rolldown pipeline. Its named and default imports of the empty module
      // must not fail that bundle with MISSING_EXPORT.
      const result = await server.environments.client.transformRequest("/app/client/values.tsx");
      const importLine = (result?.code ?? "")
        .split("\n")
        .find((line) => line.includes("optional-dep-user"));
      const url = /from "([^"]*\/deps[^/"]*\/optional-dep-user\.js[^"]*)"/.exec(
        importLine ?? "",
      )?.[1];
      expect(url, importLine).toBeDefined();
      const res = await fetch(`${baseUrl}${url}`);
      const code = await res.text();
      expect(res.status, code.slice(0, 500)).toBe(200);
      expect(code).toContain("dependencyValues");
      expect(code).not.toContain('some-lib"');
      expect(code).not.toContain("vinext:empty-alias-module");
    });

    it("serves the browser no named or default import of the empty module", async () => {
      // The browser links ES modules natively: a named or default import of an
      // export the empty module lacks would be a SyntaxError there.
      const result = await server.environments.client.transformRequest("/app/client/values.tsx");
      const code = result?.code ?? "";
      const emptyModuleImports = code
        .split("\n")
        .filter((line) => line.startsWith("import ") && line.includes("vinext:empty-alias-"));
      // The namespace import keeps the empty module; the named and default
      // imports take modules that export exactly those names.
      expect(emptyModuleImports).toEqual([
        expect.stringMatching(
          /^import \* as namespaceImport from "[^"]*vinext:empty-alias-module";/,
        ),
        expect.stringMatching(
          /^import \{ someExport as namedImport \} from "[^"]*vinext:empty-alias-exports:[\w,-]+";/,
        ),
        expect.stringMatching(
          /^import defaultImport from "[^"]*vinext:empty-alias-exports:[\w,-]+";/,
        ),
        expect.stringMatching(
          /^import \{ "a%b" as percentImport \} from "[^"]*vinext:empty-alias-exports:[\w,-]+";/,
        ),
      ]);
      // Each module exports exactly the imported name, through the dev
      // server's URL decoding too.
      const exportedNames = ["someExport", "default", '"a%b"'];
      for (const [index, line] of emptyModuleImports.slice(1).entries()) {
        const url = /from "([^"]+)"/.exec(line)?.[1] ?? "";
        const res = await fetch(`${baseUrl}${url}`);
        const code = await res.text();
        expect(res.status, code.slice(0, 500)).toBe(200);
        expect(code).toMatch(new RegExp(`export \\{ _0 as ${exportedNames[index]} \\}`));
      }
    });
  });

  describe("source-phase imports", () => {
    it("points a source-phase import at a module that exports default", async () => {
      // Rolldown links `import source x from "some-lib"` to the module's
      // `default` export, which the empty module lacks (MISSING_EXPORT).
      const result = await server.environments.client.transformRequest("/lib/source-phase.js");
      expect(result?.code).toMatch(
        /^import source someLibSource from "[^"]*vinext:empty-alias-exports:ZGVmYXVsdA";/m,
      );
      expect(await getJson(baseUrl, "/api/source-phase")).toEqual(SOURCE_PHASE_VALUES);
    });
  });

  describe("stylesheets", () => {
    it("resolves a CSS @import of the aliased module to an empty stylesheet", async () => {
      const result = await server.environments.client.transformRequest("/app/alias.css");
      const code = result?.code ?? "";
      expect(code).toContain(".alias-css-marker");
      expect(code).not.toContain("@import");
    });
  });

  describe("assignments", () => {
    it("keeps the imported bindings read-only", async () => {
      const rsc = server.environments.rsc;
      if (!isRunnableDevEnvironment(rsc)) throw new Error("rsc is not a runnable environment");
      const { assignToImports } = (await rsc.runner.import("/lib/assignment.js")) as {
        assignToImports: () => Record<string, boolean>;
      };
      expect(assignToImports()).toEqual({
        namedAssignmentThrew: true,
        defaultAssignmentThrew: true,
        namedImportIsUndefined: true,
        defaultImportIsUndefined: true,
      });
    });
  });
});

describe("resolve-alias-false (dev, user Vite alias)", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    // `overridden-lib` is aliased to `false` in next.config.mjs, and to a real
    // module here. Explicit Vite aliases take precedence over next.config ones.
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, {
      appRouter: true,
      resolve: {
        alias: { "overridden-lib": path.join(FIXTURE_DIR, "lib/user-alias-target.js") },
      },
    }));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  it("resolves a dependency's import to the user alias target during SSR", async () => {
    const { html } = await fetchHtml(baseUrl, "/client");
    expect(html).toContain("from-user-alias");
  });

  it("pre-bundles a dependency for the browser against the user alias target", async () => {
    const result = await server.environments.client.transformRequest("/app/client/values.tsx");
    const importLine = (result?.code ?? "")
      .split("\n")
      .find((line) => line.includes("override-dep-user"));
    const url = /from "([^"]*\/deps[^/"]*\/override-dep-user\.js[^"]*)"/.exec(
      importLine ?? "",
    )?.[1];
    expect(url, importLine).toBeDefined();
    const res = await fetch(`${baseUrl}${url}`);
    const code = await res.text();
    expect(res.status, code.slice(0, 500)).toBe(200);
    expect(code).toContain("from-user-alias");
  });
});

describe("resolve-alias-false (production)", () => {
  let outDir: string | undefined;
  let server: Server | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    // The build fails to resolve "some-lib" unless the `false` alias applies
    // in every environment (RSC, SSR and client) and in worker bundles.
    // A user MDX plugin listed after vinext() compiles `lib/alias-values.mdx`
    // after vinext's normal-order plugins, so its imports must be rewritten
    // after that, or the build fails with MISSING_EXPORT.
    const rscBundle = await buildAppFixture(FIXTURE_DIR, undefined, [mdx()]);
    outDir = path.dirname(path.dirname(rscBundle));
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir,
      noCompression: true,
      silent: true,
    }));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  }, 180_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    if (outDir) await fs.rm(outDir, { recursive: true, force: true });
  });

  it("resolves ESM static imports like Turbopack", async () => {
    const response = await getJson(baseUrl, "/api/esm");
    expect(response.namespaceImport).toEqual({});
    expect(response.namedImportIsUndefined).toBe(true);
    expect(response.defaultImportIsUndefined).toBe(true);
  });

  it("resolves dynamic import() to {}", async () => {
    const response = await getJson(baseUrl, "/api/dynamic");
    expect(response.dynamicImport).toEqual({});
  });

  it("resolves require() to {}", async () => {
    const response = await getJson(baseUrl, "/api/cjs");
    expect(response.required).toEqual({});
  });

  it("re-exports named bindings as undefined and the namespace as {}", async () => {
    expect(await getJson(baseUrl, "/api/reexport")).toEqual(REEXPORT_VALUES);
  });

  it("reads imported bindings as undefined above their import declarations", async () => {
    expect(await getJson(baseUrl, "/api/hoisting")).toEqual(HOISTING_VALUES);
  });

  it("reads imported bindings as undefined from a module cycle", async () => {
    expect(await getJson(baseUrl, "/api/cycle")).toEqual(HOISTING_VALUES);
  });

  it("aliases the exact specifier with or without a query, and not a subpath", async () => {
    expect(await getJson(baseUrl, "/api/subpath")).toEqual(SUBPATH_VALUES);
  });

  it("matches a false alias ahead of an earlier string alias of its parent", async () => {
    expect(await getJson(baseUrl, "/api/overlap")).toEqual(OVERLAP_VALUES);
  });

  it("resolves a specifier spelled with an escape to the empty module", async () => {
    expect(await getJson(baseUrl, "/api/escaped")).toEqual(CLIENT_VALUES);
  });

  it("resolves named and default imports of a URI key with a query", async () => {
    expect(await getJson(baseUrl, "/api/uri")).toEqual(CLIENT_VALUES);
  });

  it("resolves imports of a data URI of another protocol through a data: key", async () => {
    expect(await getJson(baseUrl, "/api/data-uri")).toEqual(CLIENT_VALUES);
  });

  it("resolves a source-phase import to undefined", async () => {
    expect(await getJson(baseUrl, "/api/source-phase")).toEqual(SOURCE_PHASE_VALUES);
  });

  it("resolves an MDX module's imports compiled by a user MDX plugin", async () => {
    expect(await getJson(baseUrl, "/api/mdx")).toEqual(HOISTING_VALUES);
  });

  it("server-renders the empty module's values in a client component", async () => {
    expect(await getClientValues(baseUrl)).toEqual(CLIENT_VALUES);
    expect(await getClientValues(baseUrl, "dependency-values")).toEqual(CLIENT_VALUES);
  });

  it("ignores a false alias set for one compiler only", async () => {
    expect(await getJson(baseUrl, "/api/per-compiler")).toEqual(PER_COMPILER_VALUES);
    expect(await getClientValues(baseUrl, "per-compiler-values")).toEqual(PER_COMPILER_VALUES);
    const clientDir = path.join(outDir ?? "", "client");
    const scripts = (await fs.readdir(clientDir, { recursive: true })).filter((file) =>
      file.endsWith(".js"),
    );
    const js = (
      await Promise.all(scripts.map((file) => fs.readFile(path.join(clientDir, file), "utf8")))
    ).join("\n");
    expect(js).toContain("per-compiler-server-module");
    expect(js).toContain("per-compiler-client-module");
  });

  it("bundles a stylesheet that imports the aliased module", async () => {
    const clientDir = path.join(outDir ?? "", "client");
    const stylesheets = (await fs.readdir(clientDir, { recursive: true })).filter((file) =>
      file.endsWith(".css"),
    );
    const css = (
      await Promise.all(stylesheets.map((file) => fs.readFile(path.join(clientDir, file), "utf8")))
    ).join("\n");
    expect(css).toContain(".alias-css-marker");
    expect(css).not.toContain("@import");
  });

  it("bundles a worker that imports the aliased module", async () => {
    const workersDir = path.join(outDir ?? "", "client", "_next", "static", "workers");
    const workers = await fs.readdir(workersDir);
    expect(workers).toHaveLength(1);
    const code = await fs.readFile(path.join(workersDir, workers[0]), "utf8");
    expect(code).toContain("postMessage");
    expect(code).not.toContain('some-lib"');
    expect(code).not.toContain("vinext:empty-alias-module");
  });
});
