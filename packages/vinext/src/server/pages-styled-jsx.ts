/**
 * styled-jsx style collection for the Pages Router server render.
 *
 * Compiled `<style jsx>` elements render styled-jsx's `JSXStyle`, which on the
 * server only records its rules into the `StyleRegistry` found in context and
 * renders nothing. Without a registry it returns null, so the HTML would carry
 * the `jsx-<hash>` class names but no `<style>` at all (#1556). Next.js wraps
 * every Pages render in a per-request `<StyleRegistry>` and emits
 * `jsxStyleRegistry.styles()` into the document head:
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/render.tsx
 * (`createStyleRegistry`, `<StyleRegistry registry={jsxStyleRegistry}>`,
 * `defaultGetInitialProps`, and `styles = jsxStyleRegistry.styles()`).
 *
 * The registry must be the same styled-jsx module instance the compiled code
 * imports (`styled-jsx/style`), or `JSXStyle` reads a different context. The
 * runtime is therefore not imported here: it comes from
 * `virtual:vinext-styled-jsx-runtime` (see `plugins/styled-jsx.ts`), which
 * resolves `styled-jsx` from Next's own dependency graph exactly as the
 * compiled imports do, and exports nulls when no `next` package provides it.
 *
 * Adapted from cloudflare/vinext#2220 (registry wrap + style serialization +
 * styles registered after the shell placed after the root element).
 */
import React, {
  isValidElement,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";

type StyledJsxStyleOptions = { nonce?: string };

type StyledJsxSheetRegistry = {
  styles(options?: StyledJsxStyleOptions): ReactElement[];
  flush(): void;
};

/** The subset of the `styled-jsx` module the Pages render needs. */
export type PagesStyledJsxRuntime = {
  StyleRegistry: unknown;
  createStyleRegistry: unknown;
};

export type PagesStyledJsxRegistry = {
  /** Wrap a page tree so `<style jsx>` registers its rules for this render. */
  wrap(element: ReactNode): ReactNode;
  /** Take the registered styles as `<style>` elements and empty the registry. */
  takeStyles(options?: StyledJsxStyleOptions): ReactElement[];
  /** Take the registered styles as an HTML string and empty the registry. */
  takeStylesHTML(options?: StyledJsxStyleOptions): string;
};

const NO_STYLED_JSX: PagesStyledJsxRegistry = {
  wrap: (element) => element,
  takeStyles: () => [],
  takeStylesHTML: () => "",
};

function escapeAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
}

/**
 * Serialize styled-jsx's `<style id="__jsx-…" nonce dangerouslySetInnerHTML>`
 * elements synchronously. The streamed response writes the late styles while
 * closing the stream, where an async React render is not available. The `id`
 * is kept so the browser registry adopts these tags on hydration instead of
 * inserting duplicates (styled-jsx `selectFromServer`).
 */
function stylesToHTML(styles: readonly ReactElement[]): string {
  let html = "";
  for (const style of styles) {
    if (!isValidElement(style)) continue;
    const props = style.props as {
      id?: string;
      nonce?: string;
      dangerouslySetInnerHTML?: { __html?: string };
    };
    const id = props.id ? ` id="${escapeAttribute(props.id)}"` : "";
    const nonce = props.nonce ? ` nonce="${escapeAttribute(props.nonce)}"` : "";
    html += `<style${id}${nonce}>${props.dangerouslySetInnerHTML?.__html ?? ""}</style>`;
  }
  return html;
}

/**
 * Create the per-render styled-jsx registry. With no runtime (the app has no
 * `next` package, so it cannot compile `<style jsx>` either) every operation
 * is a no-op and the page tree is left unwrapped.
 */
export function createPagesStyledJsxRegistry(
  runtime: PagesStyledJsxRuntime | null | undefined,
): PagesStyledJsxRegistry {
  if (
    !runtime ||
    typeof runtime.createStyleRegistry !== "function" ||
    runtime.StyleRegistry == null
  ) {
    return NO_STYLED_JSX;
  }
  const StyleRegistry = runtime.StyleRegistry as ComponentType<{
    registry: StyledJsxSheetRegistry;
    children?: ReactNode;
  }>;
  const registry = (runtime.createStyleRegistry as () => StyledJsxSheetRegistry)();

  const takeStyles = (options?: StyledJsxStyleOptions): ReactElement[] => {
    const styles = registry.styles(options);
    registry.flush();
    return styles;
  };

  return {
    wrap: (element) => React.createElement(StyleRegistry, { registry }, element),
    takeStyles,
    takeStylesHTML: (options) => stylesToHTML(takeStyles(options)),
  };
}

/**
 * Insert HTML right after the element that closes the Pages root
 * (`<div id="__next">`) in a document suffix. Styles registered by content
 * that streamed after the shell (Suspense boundaries) are only known once the
 * body stream ends, after the head was sent. Next.js awaits `allReady` and
 * has no such styles; placing them right after the root keeps them in the
 * document before the page scripts hydrate.
 */
export function insertHtmlAfterPagesRoot(shellSuffix: string, html: string): string {
  if (!html) return shellSuffix;
  const closingRootStart = shellSuffix.toLowerCase().indexOf("</div");
  if (closingRootStart === -1) return html + shellSuffix;
  const closingRootEnd = shellSuffix.indexOf(">", closingRootStart);
  if (closingRootEnd === -1) return html + shellSuffix;
  return shellSuffix.slice(0, closingRootEnd + 1) + html + shellSuffix.slice(closingRootEnd + 1);
}
