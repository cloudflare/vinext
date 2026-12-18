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
   * registry. Mirrors `jsxStyleRegistry.styles({ nonce }); jsxStyleRegistry.flush()`.
   */
  flushStyles(nonce?: string): ReactElement[];
  /**
   * The same, as the HTML styled-jsx's `<style>` elements render to. With
   * `emittedIds`, the IDs in it are left out, and the IDs written are added.
   */
  flushStylesHTML(nonce?: string, emittedIds?: Set<string>): string;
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
    flushStylesHTML(nonce, emittedIds) {
      let rules = takeRules();
      if (emittedIds) {
        rules = rules.filter(([id]) => !emittedIds.has(id));
        for (const [id] of rules) emittedIds.add(id);
      }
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
 * Stream a Pages body's styled-jsx rules: `shellStylesHTML`, for the head, has
 * the rules the shell registered; `transform` passes the streamed body
 * through, emitting the rules that register after the shell (inside Suspense
 * boundaries that resolve later) as `<style>` elements ahead of the content
 * that uses them.
 *
 * Next.js renders the whole Pages body before writing the document, so all of
 * its rules reach the head, once each. vinext streams the body after the
 * shell, so rules that register later go into the stream, and an ID already
 * written in this document (a style the shell and a later boundary share) is
 * not written again: styled-jsx's client (`selectFromServer()`) keeps one
 * `<style id="__jsx-…">` per ID. Chunks are held until the next macrotask:
 * React writes each flush synchronously, so a batch ends on a flush boundary
 * and the styles never land inside a tag. They go between top-level children
 * of the root container, which hydration skips.
 */
export function startPagesStyledJsxStream(
  styleRegistry: PagesStyleRegistry,
  nonce: string | undefined,
): { shellStylesHTML: string; transform: TransformStream<Uint8Array, Uint8Array> } {
  const emittedIds = new Set<string>();
  const shellStylesHTML = styleRegistry.flushStylesHTML(nonce, emittedIds);
  const encoder = new TextEncoder();
  let pending: Uint8Array[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const emit = (controller: TransformStreamDefaultController<Uint8Array>) => {
    timer = null;
    const stylesHTML = styleRegistry.flushStylesHTML(nonce, emittedIds);
    if (stylesHTML) controller.enqueue(encoder.encode(stylesHTML));
    for (const chunk of pending) controller.enqueue(chunk);
    pending = [];
  };
  const transform = new TransformStream<Uint8Array, Uint8Array>({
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
  return { shellStylesHTML, transform };
}
