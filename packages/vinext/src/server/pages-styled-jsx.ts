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
import { escapeHtmlAttr } from "./html.js";

export type StyledJsxCollectorContext = Context<StyledJsxCollector | null>;

/** One render's styled-jsx registry. */
export type PagesStyleRegistry = {
  /** Wrap a Pages tree so its styled-jsx elements register in this render. */
  wrap(element: ReactNode): ReactElement;
  /**
   * The `<style>` elements registered since the last flush, emptying the
   * registry. Mirrors `jsxStyleRegistry.styles({ nonce }); jsxStyleRegistry.flush()`,
   * except that a style ID already emitted in this render is never emitted
   * again: Next.js reads the registry once, after the whole body rendered, so
   * each ID appears once, and styled-jsx's client (`selectFromServer()`)
   * expects one `<style id="__jsx-…">` per ID.
   */
  flushStyles(nonce?: string): ReactElement[];
  /** The same, as the HTML styled-jsx's `<style>` elements render to. */
  flushStylesHTML(nonce?: string): string;
};

export function createPagesStyleRegistry(
  context: StyledJsxCollectorContext | null | undefined,
): PagesStyleRegistry | null {
  if (!context) return null;
  const collector: StyledJsxCollector = { registry: null };
  const emittedIds = new Set<string>();
  const takeRules = (): Array<[string, string]> => {
    const registry = collector.registry;
    if (!registry) return [];
    // `cssRules()` leaves out empty rules, as `styles()` does.
    const rules = registry.cssRules().filter(([id]) => !emittedIds.has(id));
    registry.flush();
    for (const [id] of rules) emittedIds.add(id);
    return rules;
  };
  return {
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
      // styled-jsx's `styles()` renders `<style id="__<id>" nonce>` with the
      // rules as raw inner HTML (`dangerouslySetInnerHTML`).
      const nonceAttr = nonce ? ` nonce="${escapeHtmlAttr(nonce)}"` : "";
      return takeRules()
        .map(([id, css]) => `<style id="__${escapeHtmlAttr(id)}"${nonceAttr}>${css}</style>`)
        .join("");
    },
  };
}

/**
 * Pass a streamed Pages body through, emitting the styled-jsx rules that
 * register after the shell (inside Suspense boundaries that resolve later) as
 * `<style>` elements ahead of the content that uses them.
 *
 * Next.js renders the whole Pages body before writing the document, so all of
 * its rules reach the head. vinext streams the body after the shell, so rules
 * that register later go into the stream. Chunks are held until the next
 * macrotask: React writes each flush synchronously, so a batch ends on a flush
 * boundary and the styles never land inside a tag. They go between top-level
 * children of the root container, which hydration skips.
 */
export function createPagesStyledJsxStreamTransform(
  styleRegistry: PagesStyleRegistry,
  nonce: string | undefined,
): TransformStream<Uint8Array, Uint8Array> {
  const encoder = new TextEncoder();
  let pending: Uint8Array[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const emit = (controller: TransformStreamDefaultController<Uint8Array>) => {
    timer = null;
    const stylesHTML = styleRegistry.flushStylesHTML(nonce);
    if (stylesHTML) controller.enqueue(encoder.encode(stylesHTML));
    for (const chunk of pending) controller.enqueue(chunk);
    pending = [];
  };
  return new TransformStream({
    transform(chunk, controller) {
      pending.push(chunk);
      timer ??= setTimeout(() => {
        try {
          emit(controller);
        } catch {
          // The stream was cancelled or errored; nothing left to write to.
        }
      }, 0);
    },
    flush(controller) {
      if (timer) clearTimeout(timer);
      emit(controller);
    },
  });
}
