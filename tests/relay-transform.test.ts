/**
 * `compiler.relay` transform tests: `graphql` tagged templates become imports
 * of the Relay compiler's generated artifacts.
 *
 * Cases follow the fixtures of the `swc_relay` crate (v28) that Next.js runs
 * for `compiler.relay` (`tests/fixture/{simple,eager-es-modules}`), with the
 * defaults Turbopack applies (`turbopack-ecmascript-plugins/src/transform/relay.rs`).
 */
import { describe, expect, it } from "vite-plus/test";
import { resolveNextConfig } from "../packages/vinext/src/config/next-config.js";
import {
  createRelayPlugins,
  transformRelayGraphql,
  type ResolvedRelayConfig,
} from "../packages/vinext/src/plugins/relay.js";

const ROOT = "/project";
const DEFAULT_CONFIG: ResolvedRelayConfig = { artifactDirectory: null, language: "typescript" };

function transform(
  code: string,
  options: { id?: string; config?: Partial<ResolvedRelayConfig> } = {},
): string | null {
  return (
    transformRelayGraphql(
      code,
      options.id ?? `${ROOT}/components/file.js`,
      { ...DEFAULT_CONFIG, ...options.config },
      ROOT,
    )?.code ?? null
  );
}

describe("transformRelayGraphql", () => {
  it("replaces a query with an import of its artifact beside the module", () => {
    const code = [
      'import { graphql } from "relay-runtime";',
      "",
      "export const query = graphql`",
      "  query SampleQuery {",
      "    foo",
      "  }",
      "`;",
    ].join("\n");
    expect(transform(code)).toBe(
      [
        'import __SampleQuery from "./__generated__/SampleQuery.graphql.ts";',
        'import { graphql } from "relay-runtime";',
        "",
        "export const query = __SampleQuery;",
      ].join("\n"),
    );
  });

  it("names fragments, mutations and subscriptions after their definitions", () => {
    const code = [
      "const fragment = graphql`fragment FooFragment on Bar { id }`;",
      "const mutation = graphql`mutation FooMutation { foo }`;",
      "const subscription = graphql`subscription FooSubscription { foo }`;",
    ].join("\n");
    expect(transform(code)).toBe(
      [
        'import __FooFragment from "./__generated__/FooFragment.graphql.ts";',
        'import __FooMutation from "./__generated__/FooMutation.graphql.ts";',
        'import __FooSubscription from "./__generated__/FooSubscription.graphql.ts";',
        "const fragment = __FooFragment;",
        "const mutation = __FooMutation;",
        "const subscription = __FooSubscription;",
      ].join("\n"),
    );
  });

  it("ignores operation keywords inside # comments", () => {
    const code = [
      "graphql`",
      "  # Pagination query to be fetched upon calling 'loadMore'.",
      "  # Notice that we re-use our fragment, and the shape of this query matches our fragment spec.",
      "  query UserListPaginationQuery {",
      "    ...UserList_query",
      "  }",
      "`;",
    ].join("\n");
    expect(transform(code)).toContain(
      'import __UserListPaginationQuery from "./__generated__/UserListPaginationQuery.graphql.ts";',
    );
  });

  it("resolves artifactDirectory against the project root", () => {
    const code = "export default graphql`query pagesQuery { greeting }`;";
    expect(
      transform(code, {
        id: `${ROOT}/pages/nested/index.tsx`,
        config: { artifactDirectory: "./__generated__" },
      }),
    ).toBe(
      [
        'import __pagesQuery from "../../__generated__/pagesQuery.graphql.ts";',
        "export default __pagesQuery;",
      ].join("\n"),
    );
    expect(
      transform(code, {
        id: `${ROOT}/src/index.ts`,
        config: { artifactDirectory: "src/relay/artifacts" },
      }),
    ).toContain('import __pagesQuery from "./relay/artifacts/pagesQuery.graphql.ts";');
  });

  it("uses .graphql.js artifacts for the javascript and flow languages", () => {
    const code = "graphql`query Foo { foo }`;";
    expect(transform(code, { config: { language: "javascript" } })).toContain(
      'import __Foo from "./__generated__/Foo.graphql.js";',
    );
    expect(transform(code, { config: { language: "flow" } })).toContain(
      'import __Foo from "./__generated__/Foo.graphql.js";',
    );
  });

  it("keeps the imports after the directive prologue", () => {
    const code = [
      '"use server";',
      "",
      "export async function setValue() {",
      "  return graphql`mutation actionsSetThingMutation { setThing }`;",
      "}",
    ].join("\n");
    expect(transform(code)).toBe(
      [
        '"use server";',
        'import __actionsSetThingMutation from "./__generated__/actionsSetThingMutation.graphql.ts";',
        "",
        "",
        "export async function setValue() {",
        "  return __actionsSetThingMutation;",
        "}",
      ].join("\n"),
    );
  });

  it("parses TypeScript and JSX modules", () => {
    const tsx = [
      "type Props = { id: string };",
      "const query = graphql`query TsxQuery { foo }`;",
      "export const View = (props: Props) => <div>{props.id}</div>;",
    ].join("\n");
    expect(transform(tsx, { id: `${ROOT}/app/page.tsx` })).toContain("const query = __TsxQuery;");
  });

  it("imports an artifact once when a module repeats a definition", () => {
    const code = "a(graphql`query Foo { foo }`);\nb(graphql`query Foo { foo }`);";
    expect(transform(code)).toBe(
      'import __Foo from "./__generated__/Foo.graphql.ts";\na(__Foo);\nb(__Foo);',
    );
  });

  it("leaves other tags, untagged templates and templates without a definition alone", () => {
    expect(transform("const q = gql`query Foo { foo }`; // graphql")).toBeNull();
    expect(transform("const q = `query Foo { foo }`; // graphql")).toBeNull();
    expect(transform("const q = graphql`{ foo }`;")).toBeNull();
    expect(transform("const q = graphql;")).toBeNull();
  });

  it("strips the module id's query when resolving the artifact", () => {
    expect(
      transform("graphql`query Foo { foo }`;", { id: `${ROOT}/components/file.js?v=123` }),
    ).toContain('import __Foo from "./__generated__/Foo.graphql.ts";');
  });

  it("names the binding so it neither collides with nor is shadowed by the module's own", () => {
    // A top-level `__Foo` would make the import a duplicate declaration.
    expect(transform("const __Foo = 1;\nexport const q = graphql`query Foo { foo }`;")).toBe(
      [
        'import __Foo1 from "./__generated__/Foo.graphql.ts";',
        "const __Foo = 1;",
        "export const q = __Foo1;",
      ].join("\n"),
    );
    // A parameter named `__Foo` would capture the reference.
    expect(transform("function f(__Foo) {\n  return graphql`query Foo { foo }`;\n}")).toBe(
      [
        'import __Foo1 from "./__generated__/Foo.graphql.ts";',
        "function f(__Foo) {",
        "  return __Foo1;",
        "}",
      ].join("\n"),
    );
    // Generated names avoid each other too.
    expect(
      transform(
        "const __Foo = 1;\na(graphql`query Foo { foo }`);\nb(graphql`query Foo1 { foo }`);",
      ),
    ).toBe(
      [
        'import __Foo1 from "./__generated__/Foo.graphql.ts";',
        'import __Foo11 from "./__generated__/Foo1.graphql.ts";',
        "const __Foo = 1;",
        "a(__Foo1);",
        "b(__Foo11);",
      ].join("\n"),
    );
  });

  it("parses MDX modules, compiled to JSX by vinext:mdx", () => {
    const compiledMdx = [
      'import { graphql } from "../lib/graphql.js";',
      "export const query = graphql`query MdxQuery { foo }`;",
      "function _createMdxContent() { return <p>{query.params.name}</p>; }",
      "export default function MDXContent() { return <_createMdxContent />; }",
    ].join("\n");
    expect(transform(compiledMdx, { id: `${ROOT}/content/page.mdx` })).toContain(
      "export const query = __MdxQuery;",
    );
  });

  it("returns a sourcemap", () => {
    const result = transformRelayGraphql(
      "graphql`query Foo { foo }`;",
      `${ROOT}/file.js`,
      DEFAULT_CONFIG,
      ROOT,
    );
    expect(result?.map.mappings).toBeTruthy();
  });
});

describe("createRelayPlugins", () => {
  function optimizeDepsPluginNames(
    relay: ResolvedRelayConfig | null,
    transpiledPackages: string[] = ["relay-lib"],
  ): string[] {
    const [plugin] = createRelayPlugins({
      getConfig: () => relay,
      getRoot: () => ROOT,
      getTranspiledPackages: () => transpiledPackages,
    });
    const config: { optimizeDeps?: { rolldownOptions?: { plugins?: unknown } } } = {};
    const hook = plugin!.configEnvironment;
    const handler = typeof hook === "function" ? hook : hook!.handler;
    // oxlint-disable-next-line typescript/no-explicit-any
    (handler as any).call({}, "client", config, {});
    const plugins = (config.optimizeDeps?.rolldownOptions?.plugins ?? []) as Array<{
      name: string;
    }>;
    return plugins.map((p) => p.name);
  }

  it("registers no optimizer plugin without compiler.relay", () => {
    expect(optimizeDepsPluginNames(null)).toEqual([]);
  });

  it("names the optimizer plugin after the config, which Vite's dependency hash covers by name", () => {
    const [base] = optimizeDepsPluginNames(DEFAULT_CONFIG);
    expect(base).toMatch(/^vinext:relay:optimize-deps:[0-9a-f]{8}$/);
    expect(optimizeDepsPluginNames(DEFAULT_CONFIG)).toEqual([base]);
    expect(optimizeDepsPluginNames({ ...DEFAULT_CONFIG, language: "javascript" })[0]).not.toBe(
      base,
    );
    expect(
      optimizeDepsPluginNames({ ...DEFAULT_CONFIG, artifactDirectory: "./__generated__" })[0],
    ).not.toBe(base);
    expect(optimizeDepsPluginNames(DEFAULT_CONFIG, ["relay-lib", "other"])[0]).not.toBe(base);
  });

  it("runs the MDX pass after other plugins, so it sees compiled MDX", () => {
    const plugins = createRelayPlugins({
      getConfig: () => DEFAULT_CONFIG,
      getRoot: () => ROOT,
      getTranspiledPackages: () => [],
    });
    expect(plugins.map((p) => [p.name, p.enforce])).toEqual([
      ["vinext:relay", "pre"],
      ["vinext:relay:mdx", "post"],
    ]);
  });
});

describe("resolveNextConfig compiler.relay", () => {
  it("is null when compiler.relay is not set", async () => {
    expect((await resolveNextConfig({})).relay).toBeNull();
  });

  it("defaults language to typescript and has no artifact directory", async () => {
    const resolved = await resolveNextConfig({ compiler: { relay: { src: "./queries" } } });
    expect(resolved.relay).toEqual({ artifactDirectory: null, language: "typescript" });
  });

  it("reads artifactDirectory and language", async () => {
    const resolved = await resolveNextConfig({
      compiler: {
        relay: {
          src: "./pages",
          artifactDirectory: "./__generated__",
          language: "javascript",
          eagerEsModules: true,
        },
      },
    });
    expect(resolved.relay).toEqual({
      artifactDirectory: "./__generated__",
      language: "javascript",
    });
  });
});
