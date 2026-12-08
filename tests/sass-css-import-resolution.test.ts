/**
 * Ported from Next.js: test/e2e/app-dir/scss/npm-import-bad/npm-import-bad.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/scss/npm-import-bad/npm-import-bad.test.ts
 *
 * Sass keeps `@import 'nprogress/nprogress.css'` as a plain CSS import, and
 * Next.js fails the build with `Module not found: Can't resolve
 * 'nprogress/nprogress.css'` when the package is missing. vinext finds those
 * targets before Vite compiles the stylesheet, so it can resolve them and
 * report Next's message instead of Vite's ENOENT.
 */
import { describe, expect, it } from "vite-plus/test";
import {
  findSassPlainCssImports,
  sassCssImportNotFoundMessage,
} from "../packages/vinext/src/plugins/sass.js";

const values = (code: string, id = "/root/styles/global.scss") =>
  findSassPlainCssImports(code, id).map((target) => target.value);

describe("Sass plain CSS @import targets", () => {
  it("finds the npm-import-bad target and its offset", () => {
    const code = "@import 'nprogress/nprogress.css';\n";
    const [target] = findSassPlainCssImports(code, "/root/styles/global.scss");
    expect(target).toEqual({ value: "nprogress/nprogress.css", start: 9 });
    expect(code.slice(target!.start, target!.start + target!.value.length)).toBe(
      "nprogress/nprogress.css",
    );
  });

  it("finds url() targets, quoted or not, and every entry of a list", () => {
    expect(values(`@import url("a.css"), url(b), 'c.css', 'partial';`)).toEqual([
      "a.css",
      "b",
      "c.css",
    ]);
  });

  it("treats a media-qualified import as plain CSS", () => {
    expect(values(`@import 'print' print;`)).toEqual(["print"]);
  });

  it("leaves Sass imports, root-relative paths, URLs with a scheme and interpolation", () => {
    expect(
      values(
        [
          `@import 'variables';`,
          `@import '/public/reset.css';`,
          `@import '//cdn.example.com/a.css';`,
          `@import 'https://example.com/a.css';`,
          `@import url(data:text/css,a{});`,
          `@import '#{$theme}.css';`,
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("ignores imports inside comments and strings", () => {
    expect(
      values(
        [
          `/* @import 'comment.css'; */`,
          `// @import 'line.css';`,
          `$value: "@import 'string.css'";`,
          `@import 'real.css';`,
        ].join("\n"),
      ),
    ).toEqual(["real.css"]);
  });

  it("reads indented syntax statements up to the newline", () => {
    expect(values(`@import 'a.css'\n.red\n  color: red\n`, "/root/styles/global.sass")).toEqual([
      "a.css",
    ]);
  });

  it("uses Next's module-not-found message", () => {
    const message = sassCssImportNotFoundMessage(
      "/root",
      "/root/styles/global.scss?direct",
      "nprogress/nprogress.css",
    );
    expect(message).toBe(
      "./styles/global.scss\n" +
        "Module not found: Can't resolve 'nprogress/nprogress.css'\n" +
        "\nhttps://nextjs.org/docs/messages/module-not-found",
    );
    // The assertion test/e2e/app-dir/scss/npm-import-bad makes on the build output.
    expect(message).toMatch(/Can't resolve '[^']*?nprogress[^']*?'/);
  });
});
