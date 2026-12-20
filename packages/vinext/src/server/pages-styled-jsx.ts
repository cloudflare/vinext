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
 *   `<StyleRegistry registry={jsxStyleRegistry}>`, `defaultGetInitialProps`
 *   and `styledJsxInsertedHTML`)
 *
 * vinext provides a collector instead (`vinext/shims/styled-jsx-registry`), in
 * which the first styled-jsx element of the render creates the registry, so
 * apps without styled-jsx never load it.
 */
import React, { type Context, type ReactElement, type ReactNode } from "react";
import type { StyledJsxCollector } from "vinext/shims/styled-jsx-registry";
import { isEdgeApiRuntime } from "./edge-api-runtime.js";
import { escapeHtmlAttr } from "./html.js";

export type StyledJsxCollectorContext = Context<StyledJsxCollector | null>;

/** One render's styled-jsx registry. */
export type PagesStyleRegistry = {
  /** Wrap a Pages tree so its styled-jsx elements register in this render. */
  wrap(element: ReactNode): ReactElement;
  /**
   * The `<style>` elements registered since the last flush, emptying the
   * registry. Mirrors `jsxStyleRegistry.styles({ nonce }); jsxStyleRegistry.flush()`.
   */
  flushStyles(nonce?: string): ReactElement[];
  /** The same, as the HTML styled-jsx's `<style>` elements render to. */
  flushStylesHTML(nonce?: string): string;
  /** Whether a styled-jsx element or hook of this render created its registry. */
  isUsed(): boolean;
};

export function createPagesStyleRegistry(
  context: StyledJsxCollectorContext | null | undefined,
): PagesStyleRegistry | null {
  if (!context) return null;
  const collector: StyledJsxCollector = { registry: null };
  const takeRules = (): Array<[string, string]> => {
    const registry = collector.registry;
    if (!registry) return [];
    // `cssRules()` leaves out empty rules, as `styles()` does.
    const rules = registry.cssRules();
    registry.flush();
    return rules;
  };
  return {
    isUsed() {
      return collector.registry !== null;
    },
    wrap(element) {
      return React.createElement(context.Provider, { value: collector }, element);
    },
    flushStyles(nonce) {
      // The elements styled-jsx's `styles({ nonce })` renders.
      return takeRules().map(([id, css]) =>
        React.createElement("style", {
          id: `__${id}`,
          key: `__${id}`,
          nonce: nonce || undefined,
          dangerouslySetInnerHTML: { __html: css },
        }),
      );
    },
    flushStylesHTML(nonce) {
      const rules = takeRules();
      // styled-jsx's `styles()` renders `<style id="__<id>" nonce>` with the
      // rules as raw inner HTML (`dangerouslySetInnerHTML`).
      const nonceAttr = nonce ? ` nonce="${escapeHtmlAttr(nonce)}"` : "";
      return rules
        .map(([id, css]) => `<style id="__${escapeHtmlAttr(id)}"${nonceAttr}>${css}</style>`)
        .join("");
    },
  };
}

/**
 * The document `styles` of a render whose `_document` has no `getInitialProps`
 * of its own. Next.js awaits `stream.allReady`, then renders
 * `jsxStyleRegistry.styles()` into the head (render.tsx), so the rules of
 * Suspense boundaries that resolve after the shell are in it too.
 *
 * vinext streams Pages bodies, so it waits for `allReady` only when the render
 * uses styled-jsx: when the shell (or an `AppTree` pass before it) created the
 * render's registry. A render without styled-jsx in its shell streams as
 * before, and a rule that first registers after its shell is not collected.
 *
 * The nonce follows the document Next.js would call: on the Node.js runtime,
 * the default document, or a class that inherits `Document.getInitialProps`,
 * returns the styles through `defaultGetInitialProps` with the request's
 * nonce. A `_document` without a `getInitialProps` (a function component), or
 * any page on the edge runtime, where Next.js never calls the document's
 * `getInitialProps`, gets them without one (render.tsx).
 */
export async function readPagesDocumentStylesHTML(
  styleRegistry: PagesStyleRegistry,
  bodyStream: ReadableStream<Uint8Array>,
  DocumentComponent: unknown,
  nonce: string | undefined,
  isEdgeRuntime: boolean,
): Promise<string> {
  if (!styleRegistry.isUsed()) return "";
  // A render that fails after the shell errors the body stream, which the
  // response pipeline handles; the styles are read either way.
  await (bodyStream as ReadableStream<Uint8Array> & { allReady?: Promise<void> }).allReady?.catch(
    () => {},
  );
  const documentNonce =
    !isEdgeRuntime &&
    (!DocumentComponent ||
      typeof (DocumentComponent as { getInitialProps?: unknown }).getInitialProps === "function")
      ? nonce
      : undefined;
  return styleRegistry.flushStylesHTML(documentNonce);
}

/**
 * Whether a page renders on the edge runtime. Next.js reads a page's runtime
 * as `runtime ?? config.runtime` (`get-page-static-info.ts`).
 */
export function isEdgeRuntimePage(pageModule: unknown): boolean {
  const page = pageModule as { runtime?: unknown; config?: { runtime?: unknown } } | null;
  const runtime = page?.runtime ?? page?.config?.runtime;
  return typeof runtime === "string" && isEdgeApiRuntime(runtime);
}
