/**
 * `compiler.relay`: replace each Relay `graphql` tagged template with the
 * artifact the Relay compiler generated for it.
 *
 * Ported from Next.js's Relay transform, the `swc_relay` crate (v28) that
 * `next-custom-transforms` runs (`crates/next-custom-transforms/src/chain_transforms.rs`)
 * and Turbopack wraps (`turbopack/crates/turbopack-ecmascript-plugins/src/transform/relay.rs`):
 *
 *   - A tagged template is rewritten when its tag is not an identifier other
 *     than `graphql`, and the first `(fragment|mutation|query|subscription) <name>`
 *     found in its quasis (with `#` comments stripped) names its definition.
 *   - The artifact is `<artifactDirectory>/<name>.graphql.<ext>`, with
 *     `artifactDirectory` resolved against the project root, or else
 *     `<the module's directory>/__generated__/<name>.graphql.<ext>`.
 *   - `<ext>` is `ts` for `language: "typescript"` and `js` for `"javascript"`
 *     and `"flow"`. Turbopack defaults `language` to `"typescript"`, and so
 *     does vinext.
 *
 * `swc_relay` emits `require("<artifact>")` unless `eagerEsModules` is set,
 * and a default import otherwise (Turbopack always emits the `require`).
 * Vite serves ES modules, where `require` does not exist, so vinext always
 * emits the default import, `import __<name> from "<artifact>"`, and replaces
 * the template with `__<name>`. relay-runtime reads either form the same way:
 * its `getNode` unwraps a module's `default` export. SWC gives that binding a
 * syntax context of its own, and its hygiene pass renames it when the module
 * already uses the name; vinext picks `__<name>`, `__<name>1`, `__<name>2`…,
 * the first that no identifier of the module uses.
 *
 * Next.js runs the transform on what it treats as app code: modules outside
 * `node_modules`, and modules of the packages in `transpilePackages`
 * (Turbopack's `foreign_code_context_condition`), MDX included, as `@next/mdx`
 * passes compiled MDX through the same SWC pass.
 */
import { createHash } from "node:crypto";
import path, { toSlash } from "pathslash";
import type { ESTree, Plugin } from "vite";
import MagicString from "magic-string";
import { isForeignNodeModule } from "../utils/package-name.js";
import { parseProgram, scriptParserLanguage, walkAst } from "./ast-utils.js";
import { magicStringTransformResult, type MagicStringTransformResult } from "./transform-result.js";

export type RelayLanguage = "typescript" | "javascript" | "flow";

/** `compiler.relay`, as vinext resolves it from next.config. */
export type ResolvedRelayConfig = {
  /** Where the Relay compiler writes artifacts, relative to the project root. */
  artifactDirectory: string | null;
  language: RelayLanguage;
};

// Ported from `swc_relay`'s `OPERATION_REGEX`. GraphQL names are ASCII, so
// JavaScript's ASCII `\w` matches the same names as Rust's Unicode `\w`.
const OPERATION_RE = /(fragment|mutation|query|subscription) (\w+)/;

// Cheap gate ahead of a parse. Every tag the transform rewrites in practice is
// `graphql`, so modules that never mention it are skipped.
const RELAY_CODE_RE = /\bgraphql\b/;

const SCRIPT_ID_RE = /\.(?:[cm]?[jt]s|[jt]sx)(?:[?#].*)?$/i;
// MDX reaches the Relay pass compiled to JavaScript (see `createRelayPlugins`).
const MDX_ID_RE = /\.mdx(?:[?#].*)?$/i;

function relayParserLanguage(id: string) {
  const cleanId = id.split(/[?#]/, 1)[0]!;
  return /\.mdx$/i.test(cleanId) ? "jsx" : scriptParserLanguage(cleanId);
}

/** `swc_relay`'s `strip_comments`: a `#` starts a comment that runs to the end of the line. */
function stripComments(raw: string): string {
  if (!raw.includes("#")) return raw;
  let result = "";
  for (const line of raw.split(/\r?\n/)) {
    const index = line.indexOf("#");
    result += (index === -1 ? line : line.slice(0, index)) + "\n";
  }
  return result;
}

/** `swc_relay`'s `pull_first_operation_name_from_tpl`. */
function firstDefinitionName(node: ESTree.TaggedTemplateExpression): string | null {
  for (const quasi of node.quasi.quasis) {
    const match = OPERATION_RE.exec(stripComments(quasi.value.raw));
    if (match) return match[2]!;
  }
  return null;
}

function artifactFileName(definitionName: string, language: RelayLanguage): string {
  return `${definitionName}.graphql.${language === "typescript" ? "ts" : "js"}`;
}

function importSpecifier(fromDir: string, target: string): string {
  const relative = toSlash(path.relative(fromDir, target));
  return relative.startsWith("../") ? relative : `./${relative}`;
}

/**
 * Rewrite the Relay `graphql` tagged templates of one module. Returns `null`
 * when the module has none.
 */
export function transformRelayGraphql(
  code: string,
  id: string,
  config: ResolvedRelayConfig,
  root: string,
): MagicStringTransformResult | null {
  if (!RELAY_CODE_RE.test(code)) return null;
  const lang = relayParserLanguage(id);
  if (!lang) return null;

  let program: ESTree.Program;
  try {
    program = parseProgram(code, { lang });
  } catch {
    // Leave a module that doesn't parse to the transform that reports it.
    return null;
  }

  const file = id.split(/[?#]/, 1)[0]!;
  const fileDir = path.dirname(file);
  const artifactDir =
    config.artifactDirectory === null
      ? path.join(fileDir, "__generated__")
      : path.resolve(root, config.artifactDirectory);

  // Every identifier name in the module, so the generated bindings can't
  // capture, or be captured by, one of its own.
  const usedNames = new Set<string>();
  const templates: Array<{ node: ESTree.TaggedTemplateExpression; definitionName: string }> = [];
  walkAst(program, (node) => {
    if (node.type === "Identifier" || node.type === "JSXIdentifier") {
      usedNames.add(node.name);
      return;
    }
    if (node.type !== "TaggedTemplateExpression") return;
    if (node.tag.type === "Identifier" && node.tag.name !== "graphql") return;
    const definitionName = firstDefinitionName(node);
    if (definitionName) templates.push({ node, definitionName });
  });
  if (templates.length === 0) return null;

  const s = new MagicString(code);
  // Definition name -> its local binding and the artifact's specifier.
  const imports = new Map<string, { local: string; specifier: string }>();
  const replaced: Array<{ start: number; end: number }> = [];

  for (const { node, definitionName } of templates) {
    let entry = imports.get(definitionName);
    if (!entry) {
      let local = `__${definitionName}`;
      for (let suffix = 1; usedNames.has(local); suffix++) {
        local = `__${definitionName}${suffix}`;
      }
      usedNames.add(local);
      const artifact = path.join(artifactDir, artifactFileName(definitionName, config.language));
      entry = { local, specifier: importSpecifier(fileDir, artifact) };
      imports.set(definitionName, entry);
    }

    // `swc_relay` rewrites nested templates first, then the template holding
    // them. Here the outer replacement covers the inner ones, which only
    // contribute their imports, as their rewrites are dropped with it.
    // Templates arrive in walk order, so an outer one comes before its inner ones.
    const insideReplaced = replaced.some(
      (range) => node.start >= range.start && node.end <= range.end,
    );
    if (insideReplaced) continue;
    s.overwrite(node.start, node.end, entry.local);
    replaced.push({ start: node.start, end: node.end });
  }

  // `swc_relay` prepends its imports with `prepend_stmts`, which keeps them
  // after the directive prologue ("use client", "use server", "use strict").
  let insertAt = program.hashbang?.end ?? 0;
  for (const statement of program.body) {
    if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string") break;
    insertAt = statement.end;
  }
  const declarations = [...imports.values()]
    .map(({ local, specifier }) => `import ${local} from ${JSON.stringify(specifier)};`)
    .join("\n");
  s.appendLeft(insertAt, insertAt === 0 ? `${declarations}\n` : `\n${declarations}\n`);

  return magicStringTransformResult(s);
}

/**
 * Whether Next.js treats `id` as app code for `compiler.relay`: anything
 * outside `node_modules`, and the modules of `transpilePackages`.
 */
function isRelaySourceModule(id: string, transpiledPackages: readonly string[]): boolean {
  return !id.startsWith("\0") && !isForeignNodeModule(id, transpiledPackages);
}

/**
 * The `vinext:relay` plugins, in every environment (RSC, SSR, client), in dev
 * and build:
 *
 *   - `vinext:relay` runs before other transforms on script modules, on their
 *     source, as `swc_relay` runs in Next.js's first SWC pass.
 *   - `vinext:relay:mdx` runs on MDX once it is JavaScript. The MDX compiler is
 *     vinext's own `pre` proxy or an `@mdx-js/rollup` the app registers itself,
 *     with `enforce: "pre"` (as the MDX docs show for Vite) or none, anywhere
 *     in the plugin list, so this pass runs `post`, after any of them.
 *   - Dev pre-bundles dependencies in a Rolldown build of its own, outside
 *     Vite's plugin pipeline, so the transform is registered there too, for the
 *     `transpilePackages` that get pre-bundled.
 */
export function createRelayPlugins(options: {
  getConfig: () => ResolvedRelayConfig | null;
  getRoot: () => string;
  getTranspiledPackages: () => readonly string[];
}): Plugin[] {
  const scriptFilter = { id: SCRIPT_ID_RE, code: RELAY_CODE_RE };
  const transform = (code: string, id: string) => {
    const config = options.getConfig();
    if (!config || !isRelaySourceModule(id, options.getTranspiledPackages())) return null;
    return transformRelayGraphql(code, id, config, options.getRoot());
  };

  return [
    {
      name: "vinext:relay",
      enforce: "pre",
      configEnvironment(_name, config) {
        // Only apps with `compiler.relay` need it.
        const relay = options.getConfig();
        if (!relay) return;
        const transpiledPackages = options.getTranspiledPackages();
        if (transpiledPackages.length === 0) return;
        // Vite's dependency cache hash covers optimizer plugins by name only,
        // so the name carries what the transform's output depends on: a
        // changed config then re-bundles instead of reusing stale artifacts.
        const fingerprint = createHash("sha256")
          .update(JSON.stringify([relay.artifactDirectory, relay.language, transpiledPackages]))
          .digest("hex")
          .slice(0, 8);
        config.optimizeDeps ??= {};
        config.optimizeDeps.rolldownOptions ??= {};
        const configuredPlugins = config.optimizeDeps.rolldownOptions.plugins;
        config.optimizeDeps.rolldownOptions.plugins = [
          ...(Array.isArray(configuredPlugins)
            ? configuredPlugins
            : configuredPlugins
              ? [configuredPlugins]
              : []),
          {
            name: `vinext:relay:optimize-deps:${fingerprint}`,
            transform: {
              filter: scriptFilter,
              handler: (code, id) => transform(code, id),
            },
          },
        ];
      },
      transform: {
        filter: scriptFilter,
        handler: (code, id) => transform(code, id),
      },
    },
    {
      name: "vinext:relay:mdx",
      enforce: "post",
      transform: {
        filter: { id: MDX_ID_RE, code: RELAY_CODE_RE },
        handler: (code, id) => transform(code, id),
      },
    },
  ];
}
