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
 * its `getNode` unwraps a module's `default` export.
 */
import path, { toSlash } from "pathslash";
import type { ESTree, Plugin } from "vite";
import MagicString from "magic-string";
import { parseProgram, SCRIPT_MODULE_ID_RE, scriptParserLanguage, walkAst } from "./ast-utils.js";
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
  const lang = scriptParserLanguage(id);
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

  const s = new MagicString(code);
  const imports = new Map<string, string>();
  const replaced: Array<{ start: number; end: number }> = [];

  walkAst(program, (node) => {
    if (node.type !== "TaggedTemplateExpression") return;
    if (node.tag.type === "Identifier" && node.tag.name !== "graphql") return;

    const definitionName = firstDefinitionName(node);
    if (!definitionName) return;

    const local = `__${definitionName}`;
    if (!imports.has(local)) {
      const artifact = path.join(artifactDir, artifactFileName(definitionName, config.language));
      imports.set(local, importSpecifier(fileDir, artifact));
    }

    // `swc_relay` rewrites nested templates first, then the template holding
    // them. Here the outer replacement covers the inner ones, which only
    // contribute their imports, as their rewrites are dropped with it.
    const insideReplaced = replaced.some(
      (range) => node.start >= range.start && node.end <= range.end,
    );
    if (insideReplaced) return;
    s.overwrite(node.start, node.end, local);
    replaced.push({ start: node.start, end: node.end });
  });

  if (imports.size === 0) return null;

  // `swc_relay` prepends its imports with `prepend_stmts`, which keeps them
  // after the directive prologue ("use client", "use server", "use strict").
  let insertAt = program.hashbang?.end ?? 0;
  for (const statement of program.body) {
    if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string") break;
    insertAt = statement.end;
  }
  const declarations = [...imports]
    .map(([local, specifier]) => `import ${local} from ${JSON.stringify(specifier)};`)
    .join("\n");
  s.appendLeft(insertAt, insertAt === 0 ? `${declarations}\n` : `\n${declarations}\n`);

  return magicStringTransformResult(s);
}

/**
 * The `vinext:relay` plugin. It runs before other transforms, on the module's
 * source, as `swc_relay` runs in Next.js's first SWC pass, and in every
 * environment (RSC, SSR, client), in dev and build.
 */
export function createRelayPlugin(options: {
  getConfig: () => ResolvedRelayConfig | null;
  getRoot: () => string;
}): Plugin {
  return {
    name: "vinext:relay",
    enforce: "pre",
    transform: {
      filter: {
        id: {
          include: SCRIPT_MODULE_ID_RE,
          exclude: [/\/node_modules\//, /^\0/],
        },
        code: RELAY_CODE_RE,
      },
      handler(code, id) {
        const config = options.getConfig();
        if (!config) return null;
        return transformRelayGraphql(code, id, config, options.getRoot());
      },
    },
  };
}
