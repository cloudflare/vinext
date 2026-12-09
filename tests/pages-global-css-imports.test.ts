/**
 * Ported from Next.js:
 * - test/e2e/app-dir/scss/invalid-global/invalid-global.test.ts
 * - test/e2e/app-dir/scss/invalid-global-with-app/invalid-global-with-app.test.ts
 * - test/e2e/app-dir/scss/valid-and-invalid-global/valid-and-invalid-global.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/scss/invalid-global/invalid-global.test.ts
 *
 * Turbopack rejects first-party global CSS imported by anything but
 * `pages/_app` (crates/next-api/src/module_graph.rs,
 * `validate_pages_css_imports_individual`).
 */
import { describe, expect, it } from "vite-plus/test";
import {
  findPagesGlobalCssImports,
  pagesGlobalCssImportMessage,
} from "../packages/vinext/src/plugins/pages-global-css-imports.js";

const ROOT = "/project";
const APP = `${ROOT}/pages/_app.js`;
const INDEX = `${ROOT}/pages/index.js`;
const GLOBAL = `${ROOT}/styles/global.scss`;

function graph(edges: Record<string, string[]>) {
  const ids = new Set(Object.keys(edges));
  for (const imports of Object.values(edges)) for (const id of imports) ids.add(id);
  return {
    moduleIds: ids,
    getImports: (id: string) => edges[id] ?? (ids.has(id) ? [] : null),
  };
}

describe("Pages Router global CSS imports", () => {
  it("rejects a page importing global CSS (invalid-global)", () => {
    const found = findPagesGlobalCssImports(
      graph({ "\0virtual:vinext-client-entry": [INDEX], [INDEX]: [GLOBAL] }),
      new Set([INDEX]),
      null,
    );
    expect(found).toEqual([{ importer: INDEX, stylesheet: GLOBAL }]);
  });

  it("rejects the page but not `_app` when both import it (valid-and-invalid-global)", () => {
    const found = findPagesGlobalCssImports(
      graph({ [APP]: [GLOBAL], [INDEX]: [GLOBAL] }),
      new Set([APP, INDEX]),
      APP,
    );
    expect(found).toEqual([{ importer: INDEX, stylesheet: GLOBAL }]);
  });

  it("rejects global CSS a component imported by `_app` brings in", () => {
    const component = `${ROOT}/components/nav.js`;
    const found = findPagesGlobalCssImports(
      graph({ [APP]: [component], [component]: [GLOBAL] }),
      new Set([APP]),
      APP,
    );
    expect(found).toEqual([{ importer: component, stylesheet: GLOBAL }]);
  });

  it("follows dynamic imports", () => {
    const lazy = `${ROOT}/components/lazy.js`;
    const found = findPagesGlobalCssImports(
      graph({ [INDEX]: [lazy], [lazy]: [GLOBAL] }),
      new Set([INDEX]),
      null,
    );
    expect(found).toEqual([{ importer: lazy, stylesheet: GLOBAL }]);
  });

  it("allows CSS Modules, node_modules CSS, stylesheet importers and non-CSS queries", () => {
    const found = findPagesGlobalCssImports(
      graph({
        [INDEX]: [
          `${ROOT}/pages/index.module.scss`,
          `${ROOT}/node_modules/nprogress/nprogress.css`,
          `${ROOT}/styles/raw.css?raw`,
          `${ROOT}/styles/inline.css?inline`,
          `${ROOT}/styles/asset.css?url`,
        ],
        [`${ROOT}/pages/index.module.scss`]: [GLOBAL],
      }),
      new Set([INDEX]),
      null,
    );
    expect(found).toEqual([]);
  });

  it("allows the stylesheets next/font generated, and only those", () => {
    // vinext's `?url` module for the extracted `@font-face` stylesheet
    // imports the stylesheet itself; Next.js emits that CSS as a CSS module.
    const fontCss = `${ROOT}/pages/__vinext_local_font_abc123.css`;
    const lookalike = `${ROOT}/pages/__vinext_local_font_def456.css`;
    const found = findPagesGlobalCssImports(
      graph({
        [INDEX]: [`${fontCss}?url`, lookalike],
        [`${fontCss}?url`]: [fontCss],
      }),
      new Set([INDEX]),
      null,
      (id) => id.split("?")[0] === fontCss,
    );
    expect(found).toEqual([{ importer: INDEX, stylesheet: lookalike }]);
  });

  it("ignores modules outside the pages graph", () => {
    const orphan = `${ROOT}/other/entry.js`;
    const found = findPagesGlobalCssImports(
      graph({ [orphan]: [GLOBAL], [INDEX]: [] }),
      new Set([INDEX]),
      null,
    );
    expect(found).toEqual([]);
  });

  it("reports Turbopack's issue text with Location and Import path", () => {
    const message = pagesGlobalCssImportMessage(ROOT, { importer: INDEX, stylesheet: GLOBAL });
    expect(message).toBe(
      "./pages/index.js\n" +
        "Global CSS cannot be imported from files other than your Custom <App>.\n" +
        "Due to the Global nature of stylesheets, and to avoid conflicts, Please move all " +
        "first-party global CSS imports to pages/_app.js. Or convert the import to " +
        "Component-Level CSS (CSS Modules).\n" +
        "Location: pages/index.js\n" +
        "Import path: ../styles/global.scss\n" +
        "\nhttps://nextjs.org/docs/messages/css-global",
    );
    // The assertions the Next.js tests make on the build output.
    expect(message).toContain("styles/global.scss");
    expect(message).toMatch(/Please move all first-party global CSS imports.*?pages(\/|\\)_app/);
    expect(message).toMatch(/Location:.*pages[\\/]index\.js/);
  });
});
