/**
 * styled-jsx style collection for Pages Router SSR.
 *
 * Compiled `<style jsx>` elements render styled-jsx's `JSXStyle`, which on the
 * server only records its rules in the nearest `StyleRegistry` and renders
 * nothing. Next.js wraps every Pages render in a fresh registry and writes the
 * collected rules into the document head (the `styles` of `_document`), so the
 * server HTML carries the page's styled-jsx CSS:
 *
 * @see .nextjs-ref/packages/next/src/server/render.tsx (`jsxStyleRegistry`,
 *   `<StyleRegistry registry={jsxStyleRegistry}>` and `defaultGetInitialProps`)
 *
 * The runtime is the one `vinext/shims/styled-jsx-registry` holds: null until
 * a module compiled from `<style jsx>` loads, so pages of apps without
 * styled-jsx render exactly as before.
 */
import React, { type ReactElement, type ReactNode } from "react";
import type { StyledJsxRuntime } from "vinext/shims/styled-jsx-registry";

export type { StyledJsxRuntime };

/** One render's styled-jsx registry. */
export type PagesStyleRegistry = {
  /** Wrap a Pages tree so its styled-jsx elements register in this registry. */
  wrap(element: ReactNode): ReactElement;
  /**
   * The `<style>` elements collected so far, emptying the registry. Mirrors
   * `jsxStyleRegistry.styles({ nonce }); jsxStyleRegistry.flush()`.
   */
  flushStyles(nonce?: string): ReactElement[];
};

export function createPagesStyleRegistry(
  runtime: StyledJsxRuntime | null | undefined,
): PagesStyleRegistry | null {
  if (!runtime) return null;
  const { StyleRegistry } = runtime;
  const registry = runtime.createStyleRegistry();
  return {
    wrap(element) {
      return React.createElement(StyleRegistry, { registry }, element);
    },
    flushStyles(nonce) {
      const styles = registry.styles(nonce ? { nonce } : undefined);
      registry.flush();
      return styles;
    },
  };
}

/**
 * Flush a render's styled-jsx rules to the HTML of the document's `styles`,
 * for a document whose `getInitialProps` didn't already return them. Empty
 * when nothing registered, so pages without styled-jsx render nothing extra.
 */
export async function renderPagesStyledJsxStyles(
  styleRegistry: PagesStyleRegistry | null,
  nonce: string | undefined,
  renderToString: (element: ReactElement) => Promise<string>,
): Promise<string> {
  const styles = styleRegistry?.flushStyles(nonce);
  if (!styles || styles.length === 0) return "";
  return renderToString(React.createElement(React.Fragment, null, styles));
}
