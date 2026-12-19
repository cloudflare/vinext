/**
 * Dev only: keeps a client copy of a stylesheet the server already linked
 * from overriding the stylesheets linked after it.
 *
 * A stylesheet that a Server Component imports is linked by
 * @vitejs/plugin-rsc as `<link data-rsc-css-href>`. When a Client Component
 * reached at runtime (next/dynamic, React.lazy) imports the same file, Vite
 * injects it again as `<style data-vite-dev-id>`, appended after every
 * server stylesheet, so its rules win over the CSS Modules and page styles
 * that should override them. Next.js bundles both imports as one module, so
 * the stylesheet applies once, where the server linked it.
 *
 * Vite skips its `<style>` for a `<link data-vite-dev-id>` present when its
 * client starts, but the server links don't carry that id and React can
 * insert them later (client rendering, navigations). So while a server link
 * for the same file is in the document, the client copy gets `media="not all"`:
 * kept in place, so Vite's HMR updates still reach it, but not applied. It
 * applies again if the server link goes away.
 */

const DUPLICATE_ATTRIBUTE = "data-vinext-server-css-duplicate";
const INERT_MEDIA = "not all";

// Vite's removeTimestampQuery: drops the 13-digit HMR timestamp Vite adds to
// a link it reloads, and nothing else of the query.
const TIMESTAMP_QUERY_RE = /(\?|&)t=\d{13}(?:&|$)/;
const TRAILING_SEPARATOR_RE = /[?&]$/;
// Vite's wrapId prefix and null byte placeholder for a virtual module's id.
const VALID_ID_PREFIX = "/@id/";
const NULL_BYTE_PLACEHOLDER = "__x00__";

/**
 * The Vite module id (`data-vite-dev-id`) a server stylesheet href names,
 * found the way Vite's dev server finds it for the request: its base
 * middleware strips the base from the encoded path, then its transform
 * middleware removes the HMR timestamp, applies `decodeURI`, restores the
 * null byte and unwraps a `/@id/` (virtual) id. The import's own query stays,
 * as it does in Vite's id (`global.css?theme=dark` is a module of its own).
 * A file under the root is served at its root-relative path, any other file
 * at `/@fs/<absolute path>`. A root-relative path can also be the id itself:
 * plugin-rsc links a module whose absolute-looking id is neither under the
 * root nor a file (`/virtual.css`) at that id, so both are candidates.
 */
export function serverStylesheetModuleIds(href: string, root: string, base: string): string[] {
  let id: string;
  try {
    const url = new URL(href, "http://vinext.invalid");
    // Vite's stripBase, on the encoded path, as its base middleware does.
    let pathname = url.pathname;
    const devBase = base.endsWith("/") ? base : `${base}/`;
    if (pathname === base) pathname = "/";
    else if (pathname.startsWith(devBase)) pathname = pathname.slice(devBase.length - 1);
    id = decodeURI(
      `${pathname}${url.search}`
        .replace(TIMESTAMP_QUERY_RE, "$1")
        .replace(TRAILING_SEPARATOR_RE, ""),
    ).replace(NULL_BYTE_PLACEHOLDER, "\0");
  } catch {
    return [];
  }
  if (id.startsWith(VALID_ID_PREFIX)) {
    // Vite's unwrapId: a virtual module's id, which isn't a file path.
    return [id.slice(VALID_ID_PREFIX.length).replace(NULL_BYTE_PLACEHOLDER, "\0")];
  }
  const queryIndex = id.indexOf("?");
  const pathname = queryIndex === -1 ? id : id.slice(0, queryIndex);
  const search = queryIndex === -1 ? "" : id.slice(queryIndex);
  if (pathname.startsWith("/@fs/")) {
    // As Vite's fsPathFromId: a POSIX path keeps its leading slash, a Windows
    // path starts with its drive.
    const fsPath = pathname.slice("/@fs/".length);
    return [
      `${fsPath.startsWith("/") || /^[A-Za-z]:\//.test(fsPath) ? fsPath : `/${fsPath}`}${search}`,
    ];
  }
  return [`${root.replace(/\/$/, "")}${pathname}${search}`, id];
}

function syncDuplicateStyles(root: string, base: string): void {
  const serverIds = new Set<string>();
  for (const link of document.head.querySelectorAll<HTMLLinkElement>(
    'link[rel="stylesheet"][data-rsc-css-href]',
  )) {
    for (const id of serverStylesheetModuleIds(link.getAttribute("href") ?? "", root, base)) {
      serverIds.add(id);
    }
  }

  for (const style of document.head.querySelectorAll<HTMLStyleElement>("style[data-vite-dev-id]")) {
    const duplicate = serverIds.has(style.getAttribute("data-vite-dev-id") ?? "");
    if (duplicate && !style.hasAttribute(DUPLICATE_ATTRIBUTE)) {
      style.setAttribute(DUPLICATE_ATTRIBUTE, "");
      style.setAttribute("media", INERT_MEDIA);
    } else if (!duplicate && style.hasAttribute(DUPLICATE_ATTRIBUTE)) {
      style.removeAttribute(DUPLICATE_ATTRIBUTE);
      style.removeAttribute("media");
    }
  }
}

export function installDevServerCssDedupe(root: string, base: string): void {
  syncDuplicateStyles(root, base);
  // Both kinds of stylesheet are children of <head>: Vite appends its styles
  // there and React hoists stylesheet links there. The observer runs before
  // the next paint, so the duplicate never applies.
  new MutationObserver(() => syncDuplicateStyles(root, base)).observe(document.head, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["href", "rel", "data-vite-dev-id"],
  });
}
