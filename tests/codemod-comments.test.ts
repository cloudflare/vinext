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
import { buildAppFixture } from "./helpers.js";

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

  it("checks first-party modules only", () => {
    const checked = (id: string) =>
      CODEMOD_COMMENT_MODULE_ID_RE.test(id) && !CODEMOD_COMMENT_EXCLUDED_ID_RE.test(id);
    expect(checked("/app/page.tsx")).toBe(true);
    expect(checked("/lib/util.mjs?v=123")).toBe(true);
    expect(checked("/node_modules/pkg/index.js")).toBe(false);
    expect(checked("\0virtual:vinext-rsc-entry.js")).toBe(false);
    expect(checked("/app/styles.css")).toBe(false);
  });
});
