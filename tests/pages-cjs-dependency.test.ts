/**
 * Issue #585: a Pages Router page that imports a CommonJS-only dependency from
 * node_modules (void-elements, highlight.js, ...) must render in `vinext dev`
 * on Node, as it does in Next.js. The App Router already handles this.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import path from "node:path";
import type { ViteDevServer } from "vite-plus";
import { startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/pages-cjs-dependency");
// The issue's packages in Pages routes beside an app/ directory, with the
// fixture as the root, so they resolve the same node_modules. plugin-rsc is
// loaded there and converts CommonJS in the `ssr` environment, as on main.
const HYBRID_DIR = path.join(FIXTURE_DIR, "hybrid");

describe("Pages Router dev SSR with a CommonJS dependency in a Pages-only app (#585)", () => {
  let server: ViteDevServer;
  let baseUrl: string;
  let status: number;
  let html: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, {
      prependPlugins: [
        {
          // These packages require `import-only`, which has no `require`
          // condition. The client dependency optimizer would fail to bundle
          // them and stall the dev server; only SSR is under test here.
          name: "test:exclude-import-only-requirers",
          configEnvironment(name) {
            if (name !== "client") return;
            return {
              optimizeDeps: { exclude: ["cjs-guarded-import-only", "cjs-require-import-only"] },
            };
          },
        },
      ],
    }));
    const res = await fetch(`${baseUrl}/`);
    status = res.status;
    html = await res.text();
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  it("renders a page importing a module.exports package", () => {
    expect(html).not.toContain("module is not defined");
    expect(status).toBe(200);
    expect(html).toMatch(/<p id="default-import">br is void: (<!-- -->)?true<\/p>/);
  });

  it("exposes the keys of module.exports as named exports", () => {
    expect(html).toMatch(/<p id="named-import">hr is void: (<!-- -->)?true<\/p>/);
  });

  it("follows require() between a package's own CommonJS files", () => {
    expect(html).toMatch(
      /<p id="required-files">xml\(&lt;a\/&gt;\)(<!-- -->)? (<!-- -->)?true<\/p>/,
    );
  });

  it("exports module.exports.x and Object.defineProperty(exports, ...) keys, enumerable or not", () => {
    expect(html).toMatch(
      /<p id="member-exports">member exports: (<!-- -->)?member(<!-- -->)? (<!-- -->)?defined(<!-- -->)? (<!-- -->)?hidden(<!-- -->)? (<!-- -->)?true<\/p>/,
    );
  });

  it("default-imports the whole module.exports object, even with a default key", () => {
    expect(html).toMatch(
      /<p id="nested-default">nested default: (<!-- -->)?\{&quot;default&quot;:&quot;nested&quot;,&quot;named&quot;:true\}<\/p>/,
    );
  });

  it("default-imports the default of a module marked __esModule, as Next.js does", () => {
    expect(html).toMatch(
      /<p id="es-module-default">es module default: (<!-- -->)?compiled default(<!-- -->)? (<!-- -->)?named<\/p>/,
    );
  });

  it("reads an __esModule module's default only when it is imported, and live", () => {
    expect(html).toMatch(
      /<p id="es-module-getter">es module getter: (<!-- -->)?getter named(<!-- -->)? (<!-- -->)?0(<!-- -->)? (<!-- -->)?updated<\/p>/,
    );
  });

  it("gives an ES module importing a running __esModule module its default set so far", () => {
    expect(html).toMatch(/<p id="esm-cycle">esm cycle: (<!-- -->)?a-default<\/p>/);
  });

  it("gives a dependency reading __dirname its own directory", () => {
    expect(html).toMatch(/<p id="dirname">dirname: (<!-- -->)?cjs-dirname<\/p>/);
  });

  it("gives a real file named like a synthetic require target its own __filename", () => {
    expect(html).toMatch(
      /<p id="suffixed-file">suffixed file: (<!-- -->)?actual\.vinext-require\.js<\/p>/,
    );
  });

  it("keeps a require inside a function lazy: guarded or computed, it can't fail the module", () => {
    expect(html).toMatch(
      /<p id="lazy-require">optional require: (<!-- -->)?fallback(<!-- -->)? (<!-- -->)?function<\/p>/,
    );
  });

  it("resolves a dependency's require() with the package's require condition", () => {
    expect(html).toMatch(/<p id="require-condition">require condition: (<!-- -->)?require<\/p>/);
  });

  it("gives a require-condition target its own __filename", () => {
    expect(html).toMatch(
      /<p id="require-condition-file">require condition file: (<!-- -->)?require\.cjs<\/p>/,
    );
  });

  it("loads a require-condition target that is an ES module without ESM syntax as ESM, even with module.exports in it", () => {
    expect(html).toMatch(
      /<p id="esm-require-target">esm require target: (<!-- -->)?esm esm esm<\/p>/,
    );
  });

  it("gives an extensionless require-condition target its own __filename and __dirname", () => {
    expect(html).toMatch(
      /<p id="extensionless-require-target">extensionless require target: (<!-- -->)?main(<!-- -->)? (<!-- -->)?extensionless-require-target<\/p>/,
    );
  });

  it("resolves a package whose exports map has only a require condition", () => {
    expect(html).toMatch(/<p id="require-only">require only: (<!-- -->)?require-only<\/p>/);
  });

  it("hoists requires out of class field initializers and static blocks", () => {
    expect(html).toMatch(
      /<p id="class-require">class require: (<!-- -->)?class(<!-- -->)? (<!-- -->)?class(<!-- -->)? (<!-- -->)?class<\/p>/,
    );
  });

  it("binds top-level this to exports, but not a function's this", () => {
    expect(html).toMatch(
      /<p id="this-exports">this exports: (<!-- -->)?42(<!-- -->)? (<!-- -->)?true(<!-- -->)? (<!-- -->)?1<\/p>/,
    );
  });

  it("lets var redeclare module and exports, and returns at the top level", () => {
    expect(html).toMatch(
      /<p id="wrapper-scope">wrapper scope: (<!-- -->)?wrapper(<!-- -->)? (<!-- -->)?true<\/p>/,
    );
  });

  it("requires ES modules as their namespace or their module.exports export, re-exported or their own", () => {
    expect(html).toMatch(
      /<p id="require-esm">require esm: (<!-- -->)?named(<!-- -->)? (<!-- -->)?module\.exports(<!-- -->)? (<!-- -->)?own inner<\/p>/,
    );
  });

  it("fails a require of a package with only an import condition, as Node does", async () => {
    const res = await fetch(`${baseUrl}/import-only`);
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('<p id="import-only">');
  });

  it("lets a try around a require of an import-only package catch Node's error", () => {
    expect(html).toMatch(
      /<p id="guarded-import-only">guarded import only: (<!-- -->)?fallback(<!-- -->)? (<!-- -->)?lazy-fallback(<!-- -->)? (<!-- -->)?ERR_PACKAGE_PATH_NOT_EXPORTED(<!-- -->)? (<!-- -->)?style-fallback(<!-- -->)? (<!-- -->)?TypeError:ERR_PACKAGE_IMPORT_NOT_DEFINED(<!-- -->)? (<!-- -->)?Error:ERR_PACKAGE_PATH_NOT_EXPORTED(<!-- -->)?<\/p>/,
    );
  });

  it("converts a CommonJS file written with unicode-escaped identifiers", () => {
    expect(html).toMatch(
      /<p id="escaped-identifiers">escaped identifiers: (<!-- -->)?escaped<\/p>/,
    );
  });

  it("gives a converted module a require function, so feature detection takes Node's branch", () => {
    expect(html).toMatch(
      /<p id="typeof-require">typeof require: (<!-- -->)?function(<!-- -->)? (<!-- -->)?require(<!-- -->)? (<!-- -->)?function<\/p>/,
    );
  });

  it("converts a CommonJS file that starts with a hashbang", () => {
    expect(html).toMatch(/<p id="hashbang">hashbang: (<!-- -->)?hashbang<\/p>/);
  });

  it("converts parenthesized and optional require calls", () => {
    expect(html).toMatch(/<p id="require-forms">require forms: (<!-- -->)?form form form<\/p>/);
    expect(html).toMatch(
      /<p id="require-forms-dual">dual require forms: (<!-- -->)?require require<\/p>/,
    );
  });

  it("keeps the require condition in a linked package's .cjs file outside the root", () => {
    expect(html).toMatch(
      /<p id="linked-condition">linked require condition: (<!-- -->)?require<\/p>/,
    );
  });

  it("converts the require branch of a package inside the app root", () => {
    expect(html).toMatch(
      /<p id="local-condition">in-root require condition: (<!-- -->)?require<\/p>/,
    );
  });

  it("keeps the source's own bindings named like the generated helpers", () => {
    expect(html).toMatch(
      /<p id="generated-names">generated names: (<!-- -->)?own(<!-- -->)? (<!-- -->)?own captured(<!-- -->)? (<!-- -->)?captured(<!-- -->)? (<!-- -->)?undefined<\/p>/,
    );
  });

  it("keeps the require condition in a file with a top-level return", () => {
    expect(html).toMatch(/<p id="top-level-return">top-level return: (<!-- -->)?require<\/p>/);
  });

  it("leaves an ESM module entry in a CommonJS package scope as ESM", () => {
    expect(html).toMatch(/<p id="esm-entry">module entry: (<!-- -->)?esm<\/p>/);
  });

  it("keeps a CommonJS export named like the converter's old marker", () => {
    expect(html).toMatch(
      /<p id="marker-name">marker name: (<!-- -->)?user(<!-- -->)? (<!-- -->)?user<\/p>/,
    );
  });

  it("converts a project CommonJS file named like a synthetic require target", () => {
    expect(html).toMatch(
      /<p id="suffixed-project-file">suffixed project file: (<!-- -->)?project<\/p>/,
    );
  });

  it("converts a project CommonJS file that holds a vinext-like marker comment", () => {
    expect(html).toMatch(
      /<p id="marker-comment-project-file">marker comment project file: (<!-- -->)?project<\/p>/,
    );
  });

  it("requires a CommonJS module as its whole module.exports, even with a module.exports key", () => {
    expect(html).toMatch(
      /<p id="module-exports-key">module\.exports key: (<!-- -->)?\{&quot;module\.exports&quot;:&quot;nested&quot;,&quot;value&quot;:1\}<\/p>/,
    );
  });

  it("gives a require() back into a running module its partial exports, as Node does", () => {
    expect(html).toMatch(
      /<p id="cjs-cycle">cycle: (<!-- -->)?\{&quot;before&quot;:&quot;before&quot;,&quot;seenByB&quot;:&quot;before&quot;,&quot;fromB&quot;:&quot;before&quot;\}<\/p>/,
    );
  });
});

describe("Pages Router dev SSR with a CommonJS dependency in a hybrid app (#585)", () => {
  let server: ViteDevServer;
  let baseUrl: string;
  let status: number;
  let html: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appDir: HYBRID_DIR }));
    const res = await fetch(`${baseUrl}/`);
    status = res.status;
    html = await res.text();
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  // The first App Router request compiles the rsc environment.
  it("serves the App Router beside the Pages Router", async () => {
    const res = await fetch(`${baseUrl}/app-route`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<p id="app-route">app route</p>');
  }, 60_000);

  it("leaves the ssr environment's CommonJS dependencies to plugin-rsc", async () => {
    const result = await server.environments.ssr.transformRequest(
      path.join(FIXTURE_DIR, "node_modules/cjs-void-elements/index.js"),
    );
    expect(result?.code).toContain("__cjs_module_runner_transform");
    expect(result?.code).not.toContain("vinext.commonjs-module-runner");
  });

  it("renders a page importing module.exports packages", () => {
    expect(html).not.toContain("module is not defined");
    expect(status).toBe(200);
    expect(html).toMatch(/<p id="default-import">br is void: (<!-- -->)?true<\/p>/);
    expect(html).toMatch(/<p id="named-import">hr is void: (<!-- -->)?true<\/p>/);
    expect(html).toMatch(
      /<p id="required-files">xml\(&lt;a\/&gt;\)(<!-- -->)? (<!-- -->)?true<\/p>/,
    );
  });
});
