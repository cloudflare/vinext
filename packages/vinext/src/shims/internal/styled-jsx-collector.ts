/**
 * Per-render styled-jsx style collection for Pages Router SSR.
 *
 * Next.js wraps every Pages Router render in styled-jsx's `<StyleRegistry>`
 * and renders the collected `registry.styles()` into the document: through
 * `ctx.defaultGetInitialProps()` when `_document` has `getInitialProps`, and
 * as the Document `styles` otherwise. Styles still in the registry after a
 * custom `getInitialProps` are prepended to the page HTML.
 *
 * Ported from Next.js: packages/next/src/server/render.tsx
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/render.tsx
 * (search for `jsxStyleRegistry`).
 *
 * This module never imports styled-jsx, so a render that doesn't use it pays
 * for one context provider. In server environments `vinext:styled-jsx`
 * resolves `styled-jsx` to a module that registers its runtime here once the
 * app loads it. From then on, every render is wrapped in styled-jsx's
 * `<StyleRegistry>` with the collector's registry, as Next.js does, so
 * `useStyleRegistry()` and nested registries share it. `styled-jsx/style`
 * resolves to a wrapper that adds each style to the render's collector.
 */
import React, { type ReactElement, type ReactNode } from "react";

type StyledJsxStyleProps = Record<string, unknown>;

type StyledJsxStyleElement = ReactElement<{
  id?: string;
  nonce?: string;
  dangerouslySetInnerHTML?: { __html?: string };
}>;

type StyledJsxRegistry = {
  add(props: StyledJsxStyleProps): void;
  styles(options?: { nonce?: string }): StyledJsxStyleElement[];
  flush(): void;
};

type StyledJsxRuntime = {
  StyleRegistry: React.ComponentType<{ registry?: StyledJsxRegistry; children?: ReactNode }>;
  createStyleRegistry: () => StyledJsxRegistry;
};

// The app's styled-jsx runtime, registered when the app first loads it. The
// same for every request.
let styledJsxRuntime: StyledJsxRuntime | null = null;

/** Called by the server `styled-jsx` module that `vinext:styled-jsx` generates. */
export function registerStyledJsxRuntime(runtime: StyledJsxRuntime): void {
  styledJsxRuntime ??= runtime;
}

export type StyledJsxCollector = {
  /** Wrap a render tree so the styles it registers land in this collector. */
  wrap(element: ReactNode): ReactElement;
  /** Called by the server `styled-jsx/style` wrapper for each rendered style. */
  add(props: StyledJsxStyleProps, createStyleRegistry: () => StyledJsxRegistry): void;
  /**
   * Return the styles registered since the last call as `<style>` elements
   * and flush the registry, like Next.js's `registry.styles()` +
   * `registry.flush()`. A style an earlier call of this render already
   * returned is not returned again.
   */
  takeStyles(nonce?: string): StyledJsxStyleElement[];
  /** `takeStyles()` serialized the way React renders these elements. */
  takeStylesHTML(nonce?: string): string;
};

const StyledJsxCollectorContext = React.createContext<StyledJsxCollector | null>(null);

export function useStyledJsxCollector(): StyledJsxCollector | null {
  return React.useContext(StyledJsxCollectorContext);
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function renderStyleElement(element: StyledJsxStyleElement): string {
  const { id, nonce, dangerouslySetInnerHTML } = element.props;
  const idAttribute = id === undefined ? "" : ` id="${escapeAttribute(id)}"`;
  const nonceAttribute = nonce ? ` nonce="${escapeAttribute(nonce)}"` : "";
  return `<style${idAttribute}${nonceAttribute}>${dangerouslySetInnerHTML?.__html ?? ""}</style>`;
}

export function createStyledJsxCollector(): StyledJsxCollector {
  let registry: StyledJsxRegistry | null = null;
  const takenIds = new Set<string>();

  const collector: StyledJsxCollector = {
    wrap(element) {
      const provider = React.createElement(
        StyledJsxCollectorContext.Provider,
        { value: collector },
        element,
      );
      if (!styledJsxRuntime) return provider;
      // Next.js's root `<StyleRegistry registry={jsxStyleRegistry}>`.
      registry ??= styledJsxRuntime.createStyleRegistry();
      return React.createElement(styledJsxRuntime.StyleRegistry, { registry }, provider);
    },
    add(props, createStyleRegistry) {
      registry ??= createStyleRegistry();
      registry.add(props);
    },
    takeStyles(nonce) {
      if (!registry) return [];
      const styles = registry.styles(nonce ? { nonce } : undefined);
      registry.flush();
      return styles.filter((style) => {
        const id = style.props.id;
        if (id === undefined) return true;
        if (takenIds.has(id)) return false;
        takenIds.add(id);
        return true;
      });
    },
    takeStylesHTML(nonce) {
      return collector.takeStyles(nonce).map(renderStyleElement).join("");
    },
  };
  return collector;
}
