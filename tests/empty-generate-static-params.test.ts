/**
 * An empty `generateStaticParams` under Cache Components fails with an error
 * anchored at the user's code, printed with its code frame.
 *
 * Ported from Next.js:
 * - crates/next-custom-transforms/tests/fixture/empty-gsp (the transform)
 * - test/e2e/app-dir/empty-generate-static-params (the build output)
 * https://github.com/vercel/next.js/tree/canary/test/e2e/app-dir/empty-generate-static-params
 */
import { SourceMap as NodeSourceMap } from "node:module";
import { describe, expect, it } from "vite-plus/test";
import { injectEmptyGenerateStaticParamsErrorFactory } from "../packages/vinext/src/plugins/empty-generate-static-params.js";
import {
  EMPTY_GENERATE_STATIC_PARAMS_ERROR_EXPORT,
  EMPTY_GENERATE_STATIC_PARAMS_MESSAGE,
} from "../packages/vinext/src/shims/internal/empty-generate-static-params-error.js";
import { createAppPrerenderStaticParamsResolver } from "../packages/vinext/src/server/app-prerender-static-params.js";
import {
  formatUserErrorStack,
  renderCodeFrame,
} from "../packages/vinext/src/build/user-error-report.js";

const LITERAL_PAGE = `export default function Page() {
  return <p>hello world</p>
}

export const dynamicParams = true

// Empty literal

export async function generateStaticParams() {
  return []
}
`;

const COMPUTED_PAGE = `import { Suspense } from 'react'

export default function Page() {
  return <Suspense><p>hi</p></Suspense>
}

export async function generateStaticParams() {
  // Empty at runtime but not statically analyzable, so it falls back to the
  // factory stack anchored at the declaration.
  const items: string[] = []
  return items.map((slug) => ({ slug }))
}
`;

/** The 1-based line and column the factory's `new Error` maps to, or null without a factory. */
function anchorOf(
  code: string,
  id = "/app/[slug]/page.tsx",
): { line: number; column: number } | null {
  const result = injectEmptyGenerateStaticParamsErrorFactory(code, id);
  if (result === null) return null;
  const lines = result.code.split("\n");
  const generatedLine = lines.findIndex((line) => line.includes("return new Error("));
  const generatedColumn = lines[generatedLine].indexOf("new Error(");
  const entry = new NodeSourceMap(JSON.parse(result.map.toString())).findEntry(
    generatedLine,
    generatedColumn,
  ) as { originalLine: number; originalColumn: number };
  return { line: entry.originalLine + 1, column: entry.originalColumn + 1 };
}

describe("the empty generateStaticParams factory transform", () => {
  it("anchors a lone `return []` at the array", () => {
    expect(anchorOf(LITERAL_PAGE)).toEqual({ line: 10, column: 10 });
  });

  it("anchors a computed result at the declaration", () => {
    expect(anchorOf(COMPUTED_PAGE)).toEqual({ line: 7, column: 8 });
  });

  it("anchors at the declaration when other returns could produce the result", () => {
    const code = `export async function generateStaticParams() {
  if (process.env.X) {
    return [{ slug: 'a' }]
  }
  return []
}
`;
    expect(anchorOf(code)).toEqual({ line: 1, column: 8 });
  });

  it("anchors an arrow's expression body at the array", () => {
    expect(anchorOf("export const generateStaticParams = async () => []\n")).toEqual({
      line: 1,
      column: 49,
    });
  });

  it("follows an aliased export to its local declaration", () => {
    expect(
      anchorOf("const gsp = async () => []\n\nexport { gsp as generateStaticParams }\n"),
    ).toEqual({ line: 1, column: 25 });
  });

  it("anchors a re-export at its specifier", () => {
    expect(anchorOf("export { generateStaticParams } from './shared'\n")).toEqual({
      line: 1,
      column: 10,
    });
  });

  it("leaves a module alone when generateStaticParams isn't exported", () => {
    const code = `async function generateStaticParams() {
  return []
}

export default function Page() {
  return null
}
`;
    expect(injectEmptyGenerateStaticParamsErrorFactory(code, "/app/page.tsx")).toBeNull();
  });

  it("exports a factory named generateStaticParams that builds Next.js's error", () => {
    const result = injectEmptyGenerateStaticParamsErrorFactory(
      LITERAL_PAGE,
      "/app/[slug]/page.tsx",
    );
    expect(result?.code.startsWith(LITERAL_PAGE)).toBe(true);
    expect(result?.code).toContain(
      `export const ${EMPTY_GENERATE_STATIC_PARAMS_ERROR_EXPORT} = function generateStaticParams() {`,
    );
    expect(result?.code).toContain(JSON.stringify(EMPTY_GENERATE_STATIC_PARAMS_MESSAGE));
  });
});

describe("the prerender static params resolver under Cache Components", () => {
  it("throws the module's anchored error for an empty result", async () => {
    const anchored = new Error(EMPTY_GENERATE_STATIC_PARAMS_MESSAGE);
    const resolver = createAppPrerenderStaticParamsResolver([
      {
        load: async () => ({
          generateStaticParams: async () => [],
          [EMPTY_GENERATE_STATIC_PARAMS_ERROR_EXPORT]: () => anchored,
        }),
      },
    ]);
    await expect(resolver!({ params: {}, throwOnEmptyResults: true })).rejects.toBe(anchored);
  });

  it("throws Next.js's message when the module has no factory", async () => {
    const resolver = createAppPrerenderStaticParamsResolver([
      { load: async () => ({ generateStaticParams: async () => [] }) },
    ]);
    await expect(resolver!({ params: {}, throwOnEmptyResults: true })).rejects.toThrow(
      EMPTY_GENERATE_STATIC_PARAMS_MESSAGE,
    );
  });

  it("still answers an empty result outside Cache Components", async () => {
    const resolver = createAppPrerenderStaticParamsResolver([
      { load: async () => ({ generateStaticParams: async () => [] }) },
    ]);
    await expect(resolver!({ params: {} })).resolves.toEqual([]);
  });
});

describe("the build's report of a user error", () => {
  it("prints the app frame and its code frame as next build does", () => {
    const stack =
      `Error: ${EMPTY_GENERATE_STATIC_PARAMS_MESSAGE}\n` +
      "    at generateStaticParams (/project/app/[slug]/page.tsx:10:10)\n" +
      "    at resolve (/project/node_modules/vinext/dist/server/app-prerender-static-params.js:120:15)";
    const text = formatUserErrorStack(stack, {
      cwd: "/project",
      readSource: (filePath) => (filePath === "/project/app/[slug]/page.tsx" ? LITERAL_PAGE : null),
    });
    expect(text).toBe(
      `Error: ${EMPTY_GENERATE_STATIC_PARAMS_MESSAGE}\n` +
        "    at generateStaticParams (app/[slug]/page.tsx:10:10)\n" +
        "   8 |\n" +
        "   9 | export async function generateStaticParams() {\n" +
        "> 10 |   return []\n" +
        "     |          ^\n" +
        "  11 | }\n" +
        "  12 |",
    );
  });

  it("renders @babel/code-frame's window around the declaration", () => {
    expect(renderCodeFrame(COMPUTED_PAGE, 7, 8)).toBe(
      "   5 | }\n" +
        "   6 |\n" +
        ">  7 | export async function generateStaticParams() {\n" +
        "     |        ^\n" +
        "   8 |   // Empty at runtime but not statically analyzable, so it falls back to the\n" +
        "   9 |   // factory stack anchored at the declaration.\n" +
        "  10 |   const items: string[] = []",
    );
  });
});
