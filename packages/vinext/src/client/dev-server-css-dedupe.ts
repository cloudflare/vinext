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
 *
 * The production build doesn't emit the client copy at all (see
 * plugins/layout-owned-global-css.ts).
 */

const DUPLICATE_ATTRIBUTE = "data-vinext-server-css-duplicate";
const INERT_MEDIA = "not all";

/**
 * The Vite module id (`data-vite-dev-id`) a server stylesheet href names.
 * Vite serves a file under the root at its root-relative path and any other
 * file at `/@fs/<absolute path>`. Like Vite's transform middleware, the id
 * keeps the import's query (`global.css?theme=dark` is a module of its own),
 * drops only the 13-digit HMR timestamp (`t=`) Vite adds to a link it
 * reloads, and is decoded with `decodeURI`.
 */
export function serverStylesheetModuleId(href: string, root: string, base: string): string | null {
  let pathname: string;
  let query: string;
  let decodedBase: string;
  try {
    const url = new URL(href, "http://vinext.invalid");
    pathname = decodeURI(url.pathname);
    query = decodeURI(
      url.search
        .slice(1)
        .split("&")
        .filter((param) => param !== "" && !/^t=\d{13}$/.test(param))
        .join("&"),
    );
    // Vite's `base` stays encoded: compare it decoded, as the path is.
    decodedBase = decodeURI(base);
  } catch {
    return null;
  }
  const search = query ? `?${query}` : "";
  if (decodedBase !== "/" && pathname.startsWith(decodedBase)) {
    pathname = `/${pathname.slice(decodedBase.length)}`;
  }
  if (pathname.startsWith("/@fs/")) {
    // As Vite's fsPathFromId: a POSIX path keeps its leading slash, a Windows
    // path starts with its drive.
    const fsPath = pathname.slice("/@fs/".length);
    return `${fsPath.startsWith("/") || /^[A-Za-z]:\//.test(fsPath) ? fsPath : `/${fsPath}`}${search}`;
  }
  return `${root.replace(/\/$/, "")}${pathname}${search}`;
}

function syncDuplicateStyles(root: string, base: string): void {
  const serverIds = new Set<string>();
  for (const link of document.head.querySelectorAll<HTMLLinkElement>(
    'link[rel="stylesheet"][data-rsc-css-href]',
  )) {
    const id = serverStylesheetModuleId(link.getAttribute("href") ?? "", root, base);
    if (id) serverIds.add(id);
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
