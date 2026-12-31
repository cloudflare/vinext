/**
 * Loads App Router client references in production builds from the chunks
 * their Flight rows name, as React's webpack binding does in Next.js. The
 * browser entry names none of those chunks, so its hash doesn't change when a
 * client reference is added or changes.
 *
 * React calls `__webpack_chunk_load__` for each chunk a reference's row names
 * (see server/app-client-reference-manifest.ts), and requires the reference
 * once they load. Its module chunk registers the reference as it evaluates
 * (see plugins/rsc-client-reference-loaders.ts), or, when the registering
 * module isn't the chunk's facade, the host chunk's import of that module
 * does (see build/client-reference-chunks.ts). The other chunks load the way
 * Vite's preload helper loads a dynamic import's dependencies: JS chunks are
 * modulepreloaded, the module chunk evaluates once its stylesheets load, and
 * a failure dispatches `vite:preloadError`.
 */
import {
  CLIENT_REFERENCE_CHUNK_KIND,
  CLIENT_REFERENCE_CHUNK_URL_SEPARATOR,
  CLIENT_REFERENCE_SHARED_CSS_PREFIX,
} from "../../utils/client-reference-chunks.js";

type ClientReferenceExports = Record<string, unknown>;

const registered = new Map<string, ClientReferenceExports>();

export function registerClientReference(key: string, exports: ClientReferenceExports): void {
  registered.set(key, exports);
}

/** What @vitejs/plugin-rsc/browser calls as `clientReferences.default[key]()`. */
export const clientReferences: Record<string, () => Promise<ClientReferenceExports>> = new Proxy(
  {},
  {
    get(_target, key) {
      // Not a thenable. Reference keys are hashes, so none is named "then".
      if (typeof key !== "string" || key === "then") return undefined;
      return async () => {
        const exports = registered.get(key);
        if (!exports) throw new Error(`client reference not found '${key}'`);
        return exports;
      };
    },
  },
);

// A link with each resolved href in the document, and a stylesheet with each.
// Reading every link's href for each chunk would make loading N chunks cost
// N * N reads, as the server-rendered head modulepreloads each chunk. A cached
// link only answers while it is still in this document's tree (not another
// document or a shadow root) with that href (and rel), and any other check
// rescans, so links React or the app adds, removes
// or changes are seen as an exact scan sees them.
let linksByHref = new Map<string, HTMLLinkElement>();
let stylesheetsByHref = new Map<string, HTMLLinkElement>();

const IMPORTER_RESOURCES_PRECEDENCE = "vite-rsc/importer-resources";
const CLIENT_REFERENCE_PRECEDENCE = "vite-rsc/client-reference";
const NEXT_STATIC_PREFIX = "/_next/static/";

function extractNextStaticPath(url: string): string | null {
  try {
    const pathname = new URL(url, document.baseURI).pathname;
    const idx = pathname.indexOf(NEXT_STATIC_PREFIX);
    return idx >= 0 ? pathname.slice(idx) : null;
  } catch {
    return null;
  }
}

function isCoveredByInlineStyle(href: string): boolean {
  if (typeof document.head.querySelectorAll !== "function") return false;
  const hrefStaticPath = extractNextStaticPath(href);
  for (const style of document.head.querySelectorAll<HTMLStyleElement>("style[data-href]")) {
    const dataHref = style.getAttribute("data-href");
    if (!dataHref) continue;
    for (const token of dataHref.split(/\s+/)) {
      if (!token) continue;
      if (token === href) return true;
      try {
        if (new URL(token, document.baseURI).href === href) return true;
      } catch {
        // Ignore unparseable tokens.
      }
      if (hrefStaticPath !== null && extractNextStaticPath(token) === hrefStaticPath) {
        return true;
      }
    }
  }
  return false;
}

function isLinked(href: string, stylesheet: boolean): boolean {
  if (stylesheet && isCoveredByInlineStyle(href)) return true;
  const cached = (stylesheet ? stylesheetsByHref : linksByHref).get(href);
  if (
    cached?.getRootNode() === document &&
    cached.href === href &&
    (!stylesheet || cached.rel === "stylesheet")
  ) {
    return true;
  }
  linksByHref = new Map();
  stylesheetsByHref = new Map();
  for (const link of document.getElementsByTagName("link")) {
    const linkHref = link.href;
    linksByHref.set(linkHref, link);
    if (link.rel === "stylesheet") stylesheetsByHref.set(linkHref, link);
  }
  return (stylesheet ? stylesheetsByHref : linksByHref).has(href);
}

/**
 * Insert a client-reference stylesheet link into React's precedence ordering
 * (`vite-rsc/importer-resources` < `vite-rsc/client-reference` < `dynamic`).
 * Shared cross-env stylesheets (`isSharedWithRsc`) land in
 * `vite-rsc/importer-resources` so decoding a Flight row ahead of RSC commits
 * cannot place a shared global stylesheet after route-specific server CSS
 * modules. On an SSR error shell, client references decode before React commits
 * the route's Server Component stylesheets; inserting an empty
 * `vite-rsc/importer-resources` anchor ahead of the first client-reference
 * link ensures React inserts Server Component stylesheets before client ones.
 */
function insertClientReferenceStylesheet(
  link: HTMLLinkElement,
  isSharedWithRsc: boolean,
  nonce?: string,
): void {
  if (typeof document.head.querySelectorAll !== "function") {
    document.head.appendChild(link);
    return;
  }
  const nodes = document.head.querySelectorAll<HTMLElement>(
    'link[rel="stylesheet"][data-precedence],style[data-precedence]',
  );
  let lastClientRef: HTMLElement | null = null;
  let lastImporterRes: HTMLElement | null = null;
  for (const node of nodes) {
    const prec = node.dataset.precedence;
    if (prec === CLIENT_REFERENCE_PRECEDENCE) lastClientRef = node;
    else if (prec === IMPORTER_RESOURCES_PRECEDENCE) lastImporterRes = node;
  }
  if (isSharedWithRsc) {
    if (lastImporterRes) {
      lastImporterRes.after(link);
      return;
    }
    const firstPrecedence = nodes[0] ?? null;
    if (firstPrecedence) {
      firstPrecedence.before(link);
    } else {
      document.head.appendChild(link);
    }
    return;
  }
  if (lastClientRef) {
    lastClientRef.after(link);
    return;
  }
  if (lastImporterRes) {
    lastImporterRes.after(link);
    return;
  }
  // No Server Component stylesheets exist in <head> yet (e.g. CSR error shell).
  // Anchor `vite-rsc/importer-resources` ahead of `vite-rsc/client-reference`
  // so Server Component styles committed next still precede client ones.
  const anchor = document.createElement("style");
  anchor.setAttribute("data-precedence", IMPORTER_RESOURCES_PRECEDENCE);
  if (nonce) anchor.setAttribute("nonce", nonce);
  const firstPrecedence = nodes[0] ?? null;
  if (firstPrecedence) {
    firstPrecedence.before(anchor, link);
  } else {
    document.head.appendChild(anchor);
    document.head.appendChild(link);
  }
}

const CLIENT_NONCE_SELECTORS = [
  "meta[property=csp-nonce]",
  "style[data-vinext-fonts]",
  "style[nonce]",
  "script[nonce]",
] as const;

function readDocumentNonce(): string | undefined {
  if (typeof document.querySelector !== "function") return undefined;
  for (const selector of CLIENT_NONCE_SELECTORS) {
    const el = document.querySelector<HTMLElement>(selector);
    const nonce = el?.nonce || el?.getAttribute("nonce");
    if (nonce) return nonce;
  }
  return undefined;
}

function appendLink(
  url: string,
  stylesheet: boolean,
  isSharedWithRsc = false,
): HTMLLinkElement | null {
  const href = new URL(url, document.baseURI).href;
  if (isLinked(href, stylesheet)) return null;
  const link = document.createElement("link");
  link.rel = stylesheet ? "stylesheet" : "modulepreload";
  if (!stylesheet) link.as = "script";
  link.crossOrigin = "";
  link.href = href;
  if (stylesheet) {
    // Preserve the exact `url` string as the `href` attribute so React's
    // `link[rel="stylesheet"][href="..."]` selector matches both relative paths
    // and absolute `assetPrefix` URLs, while `link.href` still reflects the
    // resolved URL.
    link.setAttribute("href", url);
  }
  const nonce = readDocumentNonce();
  if (nonce) link.setAttribute("nonce", nonce);
  if (stylesheet) {
    link.setAttribute(
      "data-precedence",
      isSharedWithRsc ? IMPORTER_RESOURCES_PRECEDENCE : CLIENT_REFERENCE_PRECEDENCE,
    );
    insertClientReferenceStylesheet(link, isSharedWithRsc, nonce);
  } else {
    document.head.appendChild(link);
  }
  linksByHref.set(href, link);
  if (stylesheet) stylesheetsByHref.set(href, link);
  return link;
}

const stylesheets = new Map<string, Promise<void>>();

/**
 * Resolves once the stylesheet loads or fails. React keeps a failed chunk's
 * promise for the rest of the session, so rejecting would fail every client
 * reference that shares the stylesheet, even once the network recovers. As in
 * Next.js, a reference renders without a stylesheet that fails to load, and
 * `vite:preloadError` still lets the app reload the page.
 */
function loadStylesheet(entry: string): Promise<void> {
  const isSharedWithRsc = entry.startsWith(CLIENT_REFERENCE_SHARED_CSS_PREFIX);
  const url = isSharedWithRsc ? entry.slice(CLIENT_REFERENCE_SHARED_CSS_PREFIX.length) : entry;
  const href = new URL(url, document.baseURI).href;
  let loaded = stylesheets.get(href);
  if (loaded) return loaded;
  const link = appendLink(url, true, isSharedWithRsc);
  loaded = link
    ? new Promise<void>((resolve) => {
        link.addEventListener("load", () => resolve());
        link.addEventListener("error", () => {
          const event: Event & { payload?: unknown } = new Event("vite:preloadError", {
            cancelable: true,
          });
          event.payload = new Error(`Unable to preload CSS for ${url}`);
          window.dispatchEvent(event);
          resolve();
        });
      })
    : Promise.resolve();
  stylesheets.set(href, loaded);
  return loaded;
}

function loadChunk(chunkId: string): Promise<unknown> {
  const url = chunkId.slice(1);
  switch (chunkId[0]) {
    case CLIENT_REFERENCE_CHUNK_KIND.module: {
      const [file, ...css] = url.split(CLIENT_REFERENCE_CHUNK_URL_SEPARATOR);
      // As in Vite's preload helper, the chunk evaluates once its stylesheets
      // load. Vite wraps this import in that helper, which dispatches
      // vite:preloadError when it fails.
      return Promise.all(css.map(loadStylesheet)).then(() => import(/* @vite-ignore */ file!));
    }
    case CLIENT_REFERENCE_CHUNK_KIND.hosted: {
      // The chunk holds the registering module without running it as it
      // loads, as with Rolldown's strictExecutionOrder. The host's import of
      // that module is the call site the bundler rewrote to run it.
      const [index, host, ...css] = url.split(CLIENT_REFERENCE_CHUNK_URL_SEPARATOR);
      return Promise.all(css.map(loadStylesheet))
        .then(
          () =>
            import(/* @vite-ignore */ host!) as Promise<{
              default: readonly (() => Promise<unknown>)[];
            }>,
        )
        .then((hostModule) => hostModule.default[Number(index)]!());
    }
    case CLIENT_REFERENCE_CHUNK_KIND.preload:
      appendLink(url, false);
      return Promise.resolve();
    default:
      return Promise.reject(new Error(`[vinext] Unknown client reference chunk '${chunkId}'`));
  }
}

(globalThis as { __webpack_chunk_load__?: (chunkId: string) => Promise<unknown> })[
  "__webpack_chunk_load__"
] = loadChunk;
