import { describe, expect, it } from "vite-plus/test";
import {
  functionScopedRequireCallees,
  hideFunctionScopedRequires,
} from "../packages/vinext/src/plugins/commonjs-lazy-require.js";

// A require() inside a function runs only when the function is called, as in
// Next.js: test/e2e/app-dir/non-root-project-monorepo/apps/web/app/source-maps-rsc/page.tsx
// (see tests/app-lazy-require.test.ts for the build it keeps working).

function calledSpecifiers(code: string, id = "/app/page.js"): string[] {
  return functionScopedRequireCallees(code, id).map(({ end }) => {
    const rest = code.slice(end);
    return /^[\s)]*\(\s*["'`]([^"'`]*)/.exec(rest)?.[1] ?? "";
  });
}

describe("functionScopedRequireCallees", () => {
  it("finds literal require calls in function bodies and parameters only", () => {
    const code = [
      `const top = require("top");`,
      `if (top) require("top-branch");`,
      `function declared() { return require("declared"); }`,
      `const arrow = () => require("arrow");`,
      `const expression = function () { return require(\`template\`); };`,
      `class Service { method() { return (require)("method"); } }`,
      `function withDefault(value = require("parameter")) { return value; }`,
      `function outer() { return () => require("inner"); }`,
    ].join("\n");

    expect(calledSpecifiers(code)).toEqual([
      "declared",
      "arrow",
      "template",
      "method",
      "parameter",
      "inner",
    ]);
  });

  it("skips requires with a non-literal argument, which vite-plugin-commonjs maps", () => {
    expect(
      calledSpecifiers(`function load(name) { return require("./locales/" + name); }`),
    ).toEqual([]);
  });

  it("parses TypeScript sources by their extension", () => {
    expect(
      calledSpecifiers(
        `function load(): unknown { return require("typed") as unknown; }`,
        "/app/page.ts",
      ),
    ).toEqual(["typed"]);
  });
});

describe("hideFunctionScopedRequires", () => {
  it("hides only the calls inside functions and restores them, keeping every offset", () => {
    const code = `const top = require("top");\nfunction load() { return require("lazy"); }\n`;
    const hidden = hideFunctionScopedRequires(code, "/app/page.js");

    expect(hidden).not.toBeNull();
    expect(hidden!.code).toHaveLength(code.length);
    expect(hidden!.code).toContain(`require("top")`);
    expect(hidden!.code).not.toContain(`require("lazy")`);
    expect(hidden!.code.match(/\brequire\b/g)).toHaveLength(1);
    expect(hidden!.restore(hidden!.code)).toBe(code);
  });

  it("returns null when no require call is inside a function", () => {
    expect(hideFunctionScopedRequires(`module.exports = require("top");`, "/app/a.js")).toBeNull();
  });

  it("keeps the previous behaviour for a module that already uses the placeholder", () => {
    expect(
      hideFunctionScopedRequires(
        `const __vnxr_ = 1;\nfunction load() { return require("lazy"); }`,
        "/app/page.js",
      ),
    ).toBeNull();
  });
});
