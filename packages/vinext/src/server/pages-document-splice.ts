/**
 * Splices framework output into a serialized custom Pages Router Document.
 *
 * `<Head>`, `<Main />` and `<NextScript />` mark their splice points with the
 * per-render token from `vinext/shims/document-placeholders`, so nothing the
 * Document renders can be taken for one. Each edit slices at a located index
 * instead of calling `String#replace`, so inserted HTML is never parsed for
 * `$&`-style replacement patterns. Like Next.js, a Document that leaves out
 * one of those components gets nothing inserted for it.
 */
import {
  getDocumentHeadCloseMarker,
  getDocumentHeadOpenMarker,
  getDocumentMainPlaceholder,
  getDocumentScriptsPlaceholder,
} from "vinext/shims/document-placeholders";

function spliceMarker(html: string, marker: string, insertion: string): string {
  const index = html.indexOf(marker);
  if (index === -1) return html;
  return html.slice(0, index) + insertion + html.slice(index + marker.length);
}

/**
 * Drop `<Head>`'s marker attribute and insert `insertion` right after its
 * opening tag. Dev HTML transforms may add attributes after the marker.
 */
export function spliceDocumentHeadOpen(html: string, token: string, insertion: string): string {
  const marker = getDocumentHeadOpenMarker(token);
  const index = html.indexOf(marker);
  if (index === -1) return html;
  const tagEnd = html.indexOf(">", index + marker.length) + 1;
  if (tagEnd === 0) return html;
  return (
    html.slice(0, index) +
    html.slice(index + marker.length, tagEnd) +
    insertion +
    html.slice(tagEnd)
  );
}

/** Insert `insertion` right before `<Head>`'s closing tag. */
export function spliceDocumentHeadClose(html: string, token: string, insertion: string): string {
  return spliceMarker(html, getDocumentHeadCloseMarker(token), insertion);
}

const NEXT_SCRIPT_WRAPPER_CLOSE = "</span>";

/**
 * Put the generated hydration scripts where `<NextScript />` rendered. Its
 * placeholder renders inside a `<span>` that carries its nonce and crossOrigin
 * props; the span is replaced along with the placeholder, since Next.js's
 * `<NextScript />` renders its scripts as a fragment. Scripts loaded later
 * (afterInteractive, lazyOnload) are then siblings of `__NEXT_DATA__`.
 */
export function spliceDocumentScripts(html: string, token: string, scripts: string): string {
  const marker = getDocumentScriptsPlaceholder(token);
  const index = html.indexOf(marker);
  if (index === -1) return html;
  let start = index;
  let end = index + marker.length;
  const wrapperStart = html.lastIndexOf("<span", index);
  if (
    wrapperStart !== -1 &&
    /^<span\b[^<>]*>$/.test(html.slice(wrapperStart, index)) &&
    html.startsWith(NEXT_SCRIPT_WRAPPER_CLOSE, end)
  ) {
    start = wrapperStart;
    end += NEXT_SCRIPT_WRAPPER_CLOSE.length;
  }
  return html.slice(0, start) + scripts + html.slice(end);
}

/** The root container that opens the page content, as `<Main />` renders it. */
const ROOT_CONTAINER_OPEN_TAG = '<div id="__next">';

/**
 * Insert `insertion` ahead of the root container that ends `prefix`, the
 * shell before the page body. Next.js's content includes that container, so
 * HTML it writes ahead of the content lands before it. Without one (a
 * Document without `<Main />`), `insertion` goes right before the body.
 */
export function insertBeforeRootContainer(prefix: string, insertion: string): string {
  if (!insertion) return prefix;
  if (!prefix.endsWith(ROOT_CONTAINER_OPEN_TAG)) return prefix + insertion;
  const index = prefix.length - ROOT_CONTAINER_OPEN_TAG.length;
  return prefix.slice(0, index) + insertion + prefix.slice(index);
}

/**
 * Replace the marker `insertBeforeRootContainer` put in a shell that HTML
 * transforms rewrote since, which may have changed the container's tag. If a
 * transform dropped the marker, `insertion` goes right before the body.
 */
export function spliceRootContainerMarker(
  prefix: string,
  marker: string,
  insertion: string,
): string {
  if (!marker) return prefix + insertion;
  const index = prefix.indexOf(marker);
  if (index === -1) return prefix + insertion;
  return prefix.slice(0, index) + insertion + prefix.slice(index + marker.length);
}

/**
 * Split the Document where `<Main />` rendered. Like Next.js, a Document
 * without `<Main />` gets the page body after its own markup.
 */
export function splitDocumentAtMain(
  html: string,
  token: string,
): { prefix: string; suffix: string } {
  const placeholder = getDocumentMainPlaceholder(token);
  const index = html.indexOf(placeholder);
  if (index === -1) return { prefix: html, suffix: "" };
  return { prefix: html.slice(0, index), suffix: html.slice(index + placeholder.length) };
}
