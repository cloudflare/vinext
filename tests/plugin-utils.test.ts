import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toSlash } from "pathslash";
import { parseAst, type ESTree } from "vite";
import { describe, expect, it } from "vite-plus/test";
import {
  booleanLiteralValue,
  getAstName,
  SCRIPT_MODULE_ID_RE,
  scriptParserLanguage,
  staticStringValue,
  stringLiteralValue,
  unwrapExpression,
  walkAst,
} from "../packages/vinext/src/plugins/ast-utils.js";
import {
  findCloudflareEntryWorkerEnvironment,
  isServerEnvironment,
} from "../packages/vinext/src/plugins/environment.js";
import {
  BARE_PACKAGE_SPECIFIER_RE,
  packageNameFromSpecifier,
} from "../packages/vinext/src/utils/package-name.js";
import {
  canonicalizeFilePath,
  isPathInside,
  isPathInsideOrEqual,
  NODE_MODULES_PATH_RE,
  stripViteModuleQuery,
} from "../packages/vinext/src/utils/path.js";

describe("plugin AST utilities", () => {
  function parseExpression(source: string, lang: "js" | "ts" = "js"): ESTree.Expression {
    const statement = parseAst(source, { lang }).body[0];
    if (statement?.type !== "ExpressionStatement") throw new Error("Expected an expression");
    return statement.expression;
  }

  it.each([
    ["/app/page.js", "jsx"],
    ["/app/page.jsx?direct", "jsx"],
    ["/app/page.cjs#fragment", "jsx"],
    ["/app/page.ts", "ts"],
    ["/app/page.mts?direct", "ts"],
    ["/app/page.cts", "ts"],
    ["/app/page.tsx", "tsx"],
    ["/app/page.json", null],
  ] as const)("classifies %s as %s", (id, expected) => {
    expect(scriptParserLanguage(id)).toBe(expected);
    expect(SCRIPT_MODULE_ID_RE.test(id)).toBe(expected !== null);
  });

  it("reads literal values and syntax-only expression wrappers", () => {
    const literal = parseExpression('"value"');
    const template = parseExpression("`cooked`");
    const wrapped = parseExpression('"value" as string', "ts");

    expect(getAstName(parseExpression("binding"))).toBe("binding");
    expect(stringLiteralValue(literal)).toBe("value");
    expect(staticStringValue(template)).toBe("cooked");
    expect(booleanLiteralValue(parseExpression("false"))).toBe(false);
    expect(stringLiteralValue(unwrapExpression(wrapped))).toBe("value");
    expect(staticStringValue(parseExpression('`${"value"}`'))).toBeNull();
  });

  it("walks children without following parent cycles and supports pruning", () => {
    const root = parseAst('pruned("hidden"); visible;');
    const firstStatement = root.body[0];
    if (firstStatement?.type !== "ExpressionStatement") throw new Error("Expected a call");
    const pruned = firstStatement.expression;
    pruned.parent = root;

    const visited: string[] = [];
    walkAst(root, (node) => {
      visited.push(node.type);
      return node === pruned ? false : undefined;
    });

    expect(visited).toEqual([
      "Program",
      "ExpressionStatement",
      "CallExpression",
      "ExpressionStatement",
      "Identifier",
    ]);
  });
});

describe("plugin module utilities", () => {
  it.each([
    ["react", "react", true],
    ["react/jsx-runtime", "react", true],
    ["@scope/pkg/subpath", "@scope/pkg", true],
    ["node:fs", null, false],
    ["fs/promises", null, true],
    ["virtual:module", null, false],
    ["#internal", null, false],
    ["./local", null, false],
    ["@scope", null, false],
  ] as const)("extracts the package name from %s", (specifier, expected, isBare) => {
    expect(packageNameFromSpecifier(specifier)).toBe(expected);
    expect(BARE_PACKAGE_SPECIFIER_RE.test(specifier)).toBe(isBare);
  });

  it("recognizes node_modules as a complete path segment", () => {
    expect(NODE_MODULES_PATH_RE.test("/app/node_modules/pkg/index.js")).toBe(true);
    expect(NODE_MODULES_PATH_RE.test("node_modules\\pkg\\index.js")).toBe(true);
    expect(NODE_MODULES_PATH_RE.test("/app/my_node_modules/pkg/index.js")).toBe(false);
  });

  it("classifies server-consumed Vite environments", () => {
    expect(isServerEnvironment({ name: "ssr", config: { consumer: "server" } })).toBe(true);
    expect(isServerEnvironment({ name: "rsc", config: {} })).toBe(true);
    expect(isServerEnvironment({ name: "client", config: { consumer: "server" } })).toBe(false);
    expect(isServerEnvironment({ name: "worker", config: { consumer: "client" } })).toBe(false);
  });

  it("finds the Cloudflare entry Worker environment beside auxiliary Workers", () => {
    // The Cloudflare plugin gives each Worker's own environment the Worker
    // entry as its build input; child environments get none.
    const worker = (manifest?: boolean) => ({
      build: {
        ...(manifest === undefined ? {} : { manifest }),
        rolldownOptions: { input: { index: "virtual:cloudflare/worker-entry" } },
      },
    });
    // A single Worker, or none.
    expect(findCloudflareEntryWorkerEnvironment({ client: {}, my_app: {} })).toBe("my_app");
    expect(findCloudflareEntryWorkerEnvironment({ client: {} })).toBeUndefined();
    // @cloudflare/vite-plugin 2.x: the entry Worker's environment is `ssr`.
    expect(findCloudflareEntryWorkerEnvironment({ client: {}, ssr: {}, aux_worker: {} })).toBe(
      "ssr",
    );
    expect(
      findCloudflareEntryWorkerEnvironment({ client: {}, ssr: worker(), aux_worker: worker() }),
    ).toBe("ssr");
    // 1.x: environments are named after Workers; only the entry Worker
    // builds a manifest.
    expect(
      findCloudflareEntryWorkerEnvironment({
        client: { build: { manifest: true } },
        my_app: worker(true),
        aux_worker: worker(false),
      }),
    ).toBe("my_app");
    // An `ssr` environment the Cloudflare plugin didn't create has no Worker
    // input.
    expect(
      findCloudflareEntryWorkerEnvironment({
        my_app: worker(true),
        ssr: {},
        aux_worker: worker(false),
      }),
    ).toBe("my_app");
    // Neither does a user environment with an input of its own, whatever its
    // name.
    const userEntry = { build: { rolldownOptions: { input: "./jobs.ts" } } };
    expect(
      findCloudflareEntryWorkerEnvironment({
        my_app: worker(true),
        aux_worker: worker(false),
        jobs: userEntry,
      }),
    ).toBe("my_app");
    expect(
      findCloudflareEntryWorkerEnvironment({
        my_app: worker(true),
        aux_worker: worker(false),
        ssr: userEntry,
      }),
    ).toBe("my_app");
    expect(
      findCloudflareEntryWorkerEnvironment({
        my_app: worker(true),
        aux_worker: worker(false),
        ssr: { build: { rollupOptions: { input: { index: "./ssr.ts" } } } },
      }),
    ).toBe("my_app");
    // 2.x sets no manifest, so a user's manifest settings on auxiliary
    // Workers don't make one of them the entry Worker.
    expect(
      findCloudflareEntryWorkerEnvironment({
        client: { build: { manifest: true } },
        ssr: worker(),
        aux_worker: worker(true),
      }),
    ).toBe("ssr");
    expect(
      findCloudflareEntryWorkerEnvironment({
        ssr: worker(),
        aux_one: worker(true),
        aux_two: worker(false),
      }),
    ).toBe("ssr");
    expect(
      findCloudflareEntryWorkerEnvironment({ worker: worker(), aux_worker: worker(true) }),
    ).toBeUndefined();
    // User overrides on every 2.x Worker can form the 1.x pattern: when it
    // points away from `ssr`, the layout is ambiguous.
    expect(
      findCloudflareEntryWorkerEnvironment({ ssr: worker(false), aux_worker: worker(true) }),
    ).toBeUndefined();
    // Both rules agree on `ssr`.
    expect(
      findCloudflareEntryWorkerEnvironment({ ssr: worker(true), aux_worker: worker(false) }),
    ).toBe("ssr");
    expect(
      findCloudflareEntryWorkerEnvironment({
        ssr: worker(),
        aux_worker: worker(),
        jobs: userEntry,
      }),
    ).toBe("ssr");
    // 2.x `viteEnvironment: { name: "worker", childEnvironments: ["ssr"] }`:
    // the child `ssr` environment has no Worker input.
    expect(findCloudflareEntryWorkerEnvironment({ worker: worker(), ssr: {} })).toBe("worker");
    expect(
      findCloudflareEntryWorkerEnvironment({ worker: worker(), ssr: {}, aux_worker: worker() }),
    ).toBeUndefined();
    // A custom 2.x entry name can't be told apart from auxiliary Workers.
    expect(
      findCloudflareEntryWorkerEnvironment({ client: {}, worker: {}, aux_worker: {} }),
    ).toBeUndefined();
    expect(
      findCloudflareEntryWorkerEnvironment({ browser: { consumer: "client" }, worker: {} }),
    ).toBe("worker");
  });
});

describe("plugin path utilities", () => {
  it("strips Vite queries and fragments and checks directory boundaries", () => {
    const root = path.join(os.tmpdir(), "vinext-plugin-utils-root");
    const child = path.join(root, "nested", "page.tsx");
    const dotDotNamedChild = path.join(root, "..cache", "page.tsx");
    const sibling = path.join(os.tmpdir(), "vinext-plugin-utils-root-sibling", "page.tsx");

    expect(stripViteModuleQuery(`${child}?direct#fragment`)).toBe(child);
    expect(isPathInside(root, child)).toBe(true);
    expect(isPathInside(root, dotDotNamedChild)).toBe(true);
    expect(isPathInside(root, root)).toBe(false);
    expect(isPathInsideOrEqual(root, root)).toBe(true);
    expect(isPathInsideOrEqual(root, sibling)).toBe(false);
  });

  it("canonicalizes existing files and preserves missing paths", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-plugin-utils-"));
    const file = path.join(directory, "module.ts");
    fs.writeFileSync(file, "export {};");
    try {
      expect(canonicalizeFilePath(file)).toBe(toSlash(fs.realpathSync.native(file)));
      expect(canonicalizeFilePath(path.join(directory, "missing.ts"))).toBe(
        toSlash(path.join(directory, "missing.ts")),
      );
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
