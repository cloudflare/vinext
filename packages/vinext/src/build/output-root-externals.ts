import MagicString from "magic-string";
import path from "pathslash";
import type { Plugin } from "vite";
import {
  magicStringTransformResult,
  omitUnusedBuildSourcemap,
  type MagicStringTransformResult,
} from "../plugins/transform-result.js";
import { escapeRegExp } from "../utils/regex.js";

/**
 * The output-root externals of one vinext instance, from every plugin that
 * keeps such an import external: the cacheability and concrete-path modules,
 * the route font and action owner manifests, the Pages client assets.
 *
 * One renderChunk pass rewrites them all (createOutputRootExternalsPlugin).
 * Each plugin rewriting its own made a server chunk that imports several of
 * them build one sourcemap per plugin, each over the whole chunk, and the
 * rewrites never overlap (each matches only its own quoted id), so a single
 * pass writes the same code.
 */
export class OutputRootExternals {
  private readonly shared = new Map<string, string>();
  private readonly environmentTargets = new Map<string, ReadonlyMap<string, string>>();
  // The merged targets per environment name, rebuilt after a change.
  private readonly byEnvironment = new Map<string, Map<string, string>>();

  /** Externals every environment's chunks point at the output root. */
  add(targets: ReadonlyMap<string, string>): void {
    for (const [id, target] of targets) this.shared.set(id, target);
    this.byEnvironment.clear();
  }

  /** Externals of one environment, which win over a shared id. */
  setEnvironment(environmentName: string, targets: ReadonlyMap<string, string>): void {
    this.environmentTargets.set(environmentName, targets);
    this.byEnvironment.delete(environmentName);
  }

  targetsFor(environmentName: string | undefined): ReadonlyMap<string, string> {
    const name = environmentName ?? "";
    let targets = this.byEnvironment.get(name);
    if (!targets) {
      targets = new Map([...this.shared, ...(this.environmentTargets.get(name) ?? [])]);
      this.byEnvironment.set(name, targets);
    }
    return targets;
  }
}

/** The renderChunk pass that applies every registered output-root external. */
export function createOutputRootExternalsPlugin(externals: OutputRootExternals): Plugin {
  return {
    name: "vinext:output-root-externals",
    apply: "build",
    renderChunk(code, chunk) {
      return omitUnusedBuildSourcemap(
        this.environment,
        rewriteOutputRootExternals(
          code,
          chunk.fileName,
          externals.targetsFor(this.environment?.name),
        ),
      );
    },
  };
}

/**
 * Rewrite external virtual ids into imports of files that live at a fixed
 * place relative to the output root.
 *
 * Some server modules (the cacheability manifest, the pregenerated concrete
 * paths, the Pages client assets) are written beside the server entry, and
 * deploy steps can rewrite them after the build. Rolldown leaves a relative
 * external specifier exactly as written, but it can move the importing module
 * into any chunk, for example a shared chunk under `_next/static/` when the
 * entry becomes a facade. Keeping the virtual id external and resolving it
 * against each chunk's own location keeps the import pointing at the file.
 *
 * `targets` maps each external id to its file path relative to the output root.
 * The map is generated on first read: a build without sourcemaps drops it
 * (see `omitUnusedBuildSourcemap`), and a server chunk's map is costly.
 */
export function rewriteOutputRootExternals(
  code: string,
  chunkFileName: string,
  targets: ReadonlyMap<string, string>,
): MagicStringTransformResult | null {
  let output: MagicString | null = null;
  const chunkDir = path.posix.dirname(chunkFileName);
  for (const [id, target] of targets) {
    if (!code.includes(id)) continue;
    let specifier = path.posix.relative(chunkDir, target);
    if (!specifier.startsWith(".")) specifier = `./${specifier}`;
    const quotedId = new RegExp(`(["'])${escapeRegExp(id)}\\1`, "g");
    for (const match of code.matchAll(quotedId)) {
      output ??= new MagicString(code);
      const quote = match[1];
      output.overwrite(match.index, match.index + match[0].length, quote + specifier + quote);
    }
  }
  if (output === null) return null;
  return magicStringTransformResult(output);
}
