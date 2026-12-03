/**
 * Ported from Next.js: test/e2e/app-dir/error-on-next-codemod-comment/error-on-next-codemod-comment.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/error-on-next-codemod-comment/error-on-next-codemod-comment.test.ts
 *
 * Next's SWC `lint_codemod_comments` transform fails the build on an
 * unresolved `@next-codemod-error` comment in first-party code
 * (crates/next-custom-transforms/src/transforms/lint_codemod_comments.rs).
 */
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  CODEMOD_COMMENT_EXCLUDED_ID_RE,
  CODEMOD_COMMENT_MODULE_ID_RE,
  findCodemodCommentError,
} from "../packages/vinext/src/plugins/codemod-comments.js";
import { buildAppFixture, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-codemod-error-comment");
const MESSAGE =
  'You have an unresolved @next/codemod comment "remove jsx of next line" that needs review.\n' +
  'After review, either remove the comment if you made the necessary changes or replace "@next-codemod-error" with "@next-codemod-ignore" to bypass the build error if no action at this line can be taken.\n';

const PAGE = `export default function Page() {
  // @next-codemod-error remove jsx of next line
  return <p>hello world</p>;
}
`;

describe("@next/codemod comments", () => {
  it("fails the build with Next's message", async () => {
    await expect(buildAppFixture(FIXTURE_DIR)).rejects.toThrow(
      'You have an unresolved @next/codemod comment "remove jsx of next line" that needs review.',
    );
  }, 60_000);

  it("reports a line comment at its position", () => {
    expect(findCodemodCommentError(PAGE, "/app/page.tsx")).toEqual({
      message: MESSAGE,
      start: PAGE.indexOf("//"),
    });
  });

  it("reports a block comment", () => {
    const code = PAGE.replace(
      "// @next-codemod-error remove jsx of next line",
      "/* @next-codemod-error remove jsx of next line */",
    );
    expect(findCodemodCommentError(code, "/app/page.tsx?v=1")?.message).toBe(MESSAGE);
  });

  it.each([
    ["the comment is removed", PAGE.replace("// @next-codemod-error remove jsx of next line", "")],
    ["the comment is bypassed", PAGE.replace("@next-codemod-error", "@next-codemod-ignore")],
    [
      "the marker is in a string",
      'export const note = "@next-codemod-error remove jsx of next line";\n',
    ],
  ])("doesn't report when %s", (_name, code) => {
    expect(findCodemodCommentError(code, "/app/page.tsx")).toBeNull();
  });

  // Next's lint reports a comment only where SWC attaches it to an AST node's
  // start or end, after TypeScript is stripped. These expectations are what
  // next@16.2.7's SWC binding reports with `lintCodemodComments: true`.
  it.each([
    ["statement", "/* @next-codemod-error A */\nfoo();\n", "jsx", true],
    [
      "jsxEmpty",
      "export default () => <div>{/* @next-codemod-error B */\n}</div>;\n",
      "jsx",
      false,
    ],
    [
      "jsxEmptyInline",
      "export default () => <div>{/* @next-codemod-error B2 */}</div>;\n",
      "jsx",
      false,
    ],
    [
      "jsxEmptyOwnLine",
      "export default () => <div>{\n// @next-codemod-error B3\n}</div>;\n",
      "jsx",
      true,
    ],
    ["emptyBlock", "function f() { /* @next-codemod-error C */ }\n", "jsx", false],
    ["blockLast", "function f() {\n  g();\n  // @next-codemod-error C4\n}\n", "jsx", false],
    ["eof", "foo();\n// @next-codemod-error D\n", "jsx", true],
    ["callArg", "callSomething(/* @next-codemod-error E */\ncookies());\n", "jsx", true],
    ["afterRParen", "foo() /* @next-codemod-error G4 */;\n", "jsx", true],
    ["afterNull", "const a = null /* @next-codemod-error G9 */;\n", "jsx", true],
    ["kwReturn", "function f() { return /* @next-codemod-error G8 */ 1; }\n", "jsx", true],
    [
      "kwSuper",
      "class A extends B { m() { super /* @next-codemod-error x */.m(); } }\n",
      "jsx",
      false,
    ],
    ["regex", "const r = /a/ /* @next-codemod-error x */;\n", "jsx", true],
    ["div", "const r = a / /* @next-codemod-error x */ b;\n", "jsx", true],
    ["gtLine", "const r = a > // @next-codemod-error x\n b;\n", "jsx", true],
    ["afterArrowBlock", "const f = () => /* @next-codemod-error x */ 1;\n", "jsx", true],
    ["afterComma", "f(a, /* @next-codemod-error H */ b);\n", "jsx", true],
    ["trailingComma", "f(a, /* @next-codemod-error H2 */);\n", "jsx", false],
    ["objectProp", "const o = {\n  // @next-codemod-error I4\n  a: 1,\n};\n", "jsx", true],
    ["classBody", "class A {\n  // @next-codemod-error I3\n}\n", "jsx", false],
    [
      "beforeElse",
      "if (a) {\n  b();\n} /* @next-codemod-error H4 */ else {\n  c();\n}\n",
      "jsx",
      true,
    ],
    ["afterEqLine", "const a = // @next-codemod-error G7\n2;\n", "jsx", false],
    [
      "tsCast",
      "export function A() {\n  return (/* @next-codemod-error E2 */\n  headers() as unknown as X);\n}\n",
      "tsx",
      true,
    ],
    ["tsColonType", 'let a: /* @next-codemod-error x */ string = "";\n', "tsx", false],
    ["tsInterface", "interface A {\n  // @next-codemod-error x\n  a: string;\n}\n", "tsx", false],
    ["tsNonNull", "const a = b! /* @next-codemod-error x */;\n", "tsx", true],
    ["tsParamTrail", "function f(a: Foo /* @next-codemod-error x */) {}\n", "tsx", true],
    ["tsTypeIdentTrail", "let a: Foo /* @next-codemod-error x */ = 1;\n", "tsx", false],
    ["tsCatch", "try {} catch (e: unknown /* @next-codemod-error x */) {}\n", "tsx", false],
    ["jsxSelfClose", "const e = <div /> // @next-codemod-error x\n;\n", "jsx", false],
    ["jsxSelfCloseBlock", "const e = <div /> /* @next-codemod-error x */;\n", "jsx", true],
    // SWC's module span runs from the first token to the last.
    ["commentOnly", "// @next-codemod-error x\n", "tsx", true],
    ["moduleStartType", "/* @next-codemod-error x */ type A = 1;\n", "tsx", true],
    ["moduleEndType", "foo();\ntype A = 1; // @next-codemod-error x\n", "tsx", true],
    ["afterModuleEnd", "foo();\ntype A = 1;\n// @next-codemod-error x\n", "tsx", true],
    ["midType", "foo();\n/* @next-codemod-error x */ type A = 1;\n", "tsx", false],
    // TypeScript that compiles to runtime code keeps its span; erased syntax doesn't.
    ["tsEnum", "foo();\n/* @next-codemod-error x */ enum A { X }\n", "tsx", true],
    ["tsConstEnum", "foo();\n/* @next-codemod-error x */ const enum A { X }\n", "tsx", false],
    ["tsDeclareEnum", "foo();\n/* @next-codemod-error x */ declare enum A { X }\n", "tsx", false],
    ["tsEnumMember", "enum A { /* @next-codemod-error x */ X }\n", "tsx", false],
    [
      "tsNamespace",
      "foo();\n/* @next-codemod-error x */ namespace N { export const a = 1; }\n",
      "tsx",
      true,
    ],
    [
      "tsTypeNamespace",
      "foo();\n/* @next-codemod-error x */ namespace T { export type A = 1; }\n",
      "tsx",
      false,
    ],
    [
      "tsExportNamespace",
      "foo();\n/* @next-codemod-error x */ export namespace N { export const a = 1; }\n",
      "tsx",
      false,
    ],
    [
      "tsImportEquals",
      "foo();\n/* @next-codemod-error x */ import x = require('x');\n",
      "tsx",
      true,
    ],
    ["tsExportAssign", "foo();\n/* @next-codemod-error x */ export = foo;\n", "tsx", true],
    ["tsExportType", "foo();\n/* @next-codemod-error x */ export type A = 1;\n", "tsx", false],
    [
      "tsImportType",
      "foo();\n/* @next-codemod-error x */ import type { A } from 'a';\n",
      "tsx",
      false,
    ],
    [
      "tsDeclareConst",
      "foo();\n/* @next-codemod-error x */ declare const a: number;\n",
      "tsx",
      false,
    ],
  ])("matches Next's SWC for %s", (_name, code, extension, reported) => {
    expect(findCodemodCommentError(code, `/app/page.${extension}`) !== null).toBe(reported);
  });

  it("checks app code and transpilePackages, and skips other dependencies", async () => {
    const root = path.resolve(
      import.meta.dirname,
      "fixtures/app-codemod-comment-transpile-packages",
    );
    const { server } = await startFixtureServer(root, { listen: false });
    try {
      const rsc = server.environments.rsc;
      await expect(
        rsc.transformRequest(path.join(root, "node_modules/codemod-transpiled/index.js")),
      ).rejects.toThrow('You have an unresolved @next/codemod comment "update this dependency"');
      await expect(
        rsc.transformRequest(path.join(root, "node_modules/codemod-foreign/index.js")),
      ).resolves.not.toBeNull();
      // Reported before other transforms rewrite the module, at its source line.
      await expect(rsc.transformRequest(path.join(root, "app/jsx-in-js.js"))).rejects.toMatchObject(
        {
          message: expect.stringContaining('"check this JSX"'),
          loc: { line: 3, column: 2 },
        },
      );
    } finally {
      await server.close();
    }
  }, 60_000);

  it("parses .js modules as JSX, like Next", () => {
    const code = "export default () => <p />;\n// @next-codemod-error fix this\n";
    expect(findCodemodCommentError(code, "/app/page.js")?.message).toContain('"fix this"');
  });

  it("checks JavaScript and TypeScript modules that aren't virtual", () => {
    const checked = (id: string) =>
      CODEMOD_COMMENT_MODULE_ID_RE.test(id) && !CODEMOD_COMMENT_EXCLUDED_ID_RE.test(id);
    expect(checked("/app/page.tsx")).toBe(true);
    expect(checked("/lib/util.mjs?v=123")).toBe(true);
    expect(checked("/app/page.js#fragment")).toBe(true);
    expect(checked("\0virtual:vinext-rsc-entry.js")).toBe(false);
    expect(checked("/app/styles.css")).toBe(false);
  });
});
