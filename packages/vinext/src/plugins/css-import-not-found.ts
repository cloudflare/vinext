/**
 * Report a CSS `@import` that doesn't resolve the way Next.js does.
 *
 * Vite hands postcss-import, or Lightning CSS's bundler, the request it
 * couldn't resolve as if it were a file path, so the build fails with a bare
 * `ENOENT ... open '<path>'`. Their resolvers and loaders are private to
 * `vite:css`, so the error is rewritten as it leaves that plugin's transform.
 * Nothing runs unless the transform has already failed.
 */
import fs from "node:fs";
import { getSystemErrorName } from "node:util";
import path from "pathslash";
import type { Plugin } from "vite";

const DOCS_URL = "https://nextjs.org/docs/messages/module-not-found";

/** A comment, matched so that it is skipped, or the request of an `@import`. */
const CSS_IMPORT_RE =
  /\/\*[\s\S]*?\*\/|@import\s*(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^\s"';)]+))/g;

type Resolve = (request: string, importer: string) => Promise<{ id: string } | null>;

/**
 * Find the `@import` whose request is the file that failed to open, in `css`
 * or in a stylesheet it imports. An unresolved request is opened as written,
 * so both resolve to the same path.
 */
async function findImport(
  target: string,
  file: string,
  css: string,
  resolve: Resolve,
  seen = new Set<string>(),
): Promise<{ importer: string; request: string } | undefined> {
  const requests = Array.from(css.matchAll(CSS_IMPORT_RE), (m) => m[1] ?? m[2] ?? m[3]).filter(
    Boolean,
  );
  const request = requests.find((candidate) => path.resolve(candidate) === target);
  if (request !== undefined) return { importer: file, request };

  for (const imported of requests) {
    const relative = path.resolve(path.dirname(file), imported);
    const id = fs.existsSync(relative) ? relative : (await resolve(imported, file))?.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    let content: string;
    try {
      content = fs.readFileSync(id, "utf-8");
    } catch {
      continue;
    }
    const found = await findImport(target, id, content, resolve, seen);
    if (found) return found;
  }
  return undefined;
}

export function createCssImportNotFoundPlugin(): Plugin {
  return {
    name: "vinext:css-import-not-found",
    configResolved(config) {
      const transform = config.plugins.find((plugin) => plugin.name === "vite:css")?.transform;
      if (typeof transform !== "object") return;
      const { handler } = transform;
      transform.handler = async function (code, id, options) {
        try {
          return await handler.call(this, code, id, options);
        } catch (error) {
          // Vite overwrites `code` on a PostCSS error, so the system error is
          // identified by its number.
          const failure = error as NodeJS.ErrnoException & { loc?: { line?: number } };
          if (
            failure.syscall !== "open" ||
            !failure.path ||
            !failure.errno ||
            failure.errno >= 0 ||
            getSystemErrorName(failure.errno) !== "ENOENT" ||
            typeof failure.code !== "string"
          ) {
            throw error;
          }
          // On a PostCSS error `code` is the compiled CSS. Lightning CSS keeps
          // the system code, so search what this transform was given.
          const css = failure.code === "ENOENT" ? code : failure.code;
          const found = await findImport(
            path.resolve(failure.path),
            id.split("?")[0],
            css,
            (request, importer) => this.resolve(request, importer),
          ).catch(() => undefined); // Keep the original error.
          if (!found) throw error;
          let importer = path.relative(config.root, found.importer);
          if (!importer.startsWith("../")) importer = `./${importer}`;
          failure.message = `${importer}\nModule not found: Can't resolve '${found.request}'\n\n${DOCS_URL}`;
          // The stack still has the old message, and its frames are Vite's own.
          failure.stack = `Error: ${failure.message}`;
          // Vite gives a PostCSS system error a location with no line.
          if (!failure.loc?.line) delete failure.loc;
          throw failure;
        }
      };
    },
  };
}
