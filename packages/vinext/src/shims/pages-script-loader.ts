/**
 * Collects the next/script `<Script>` elements a Pages Router server render
 * owns, like the `scriptLoader` Next.js fills during render
 * (`updateScripts` in render.tsx, `handleDocumentScriptLoaderItems` in
 * pages/_document.tsx):
 *
 * - `beforeInteractive` scripts (from the page tree or the Document) render
 *   nothing in place. The renderer emits them in `<head>`, ahead of the
 *   framework scripts, marked `data-nscript="beforeInteractive"`.
 * - The Document's other scripts become `__NEXT_DATA__.scriptLoader`, which
 *   the client loads with `initScriptLoader` before hydrating.
 *
 * Stored on a global symbol so duplicate module instances (the dev server and
 * its module runner) share one context, and null in react-server, which has
 * no createContext.
 */
import React from "react";
import type { BeforeInteractiveInlineScript } from "./before-interactive-context.js";
import type { ScriptProps } from "./script-loader.js";

/** A captured beforeInteractive script, plus its own `defer` prop, if set. */
export type PagesBeforeInteractiveScript = BeforeInteractiveInlineScript & {
  defer?: boolean;
};

export type PagesScriptLoaderRegistry = {
  /** True while the custom `_document` renders. */
  document: boolean;
  registerBeforeInteractive(script: PagesBeforeInteractiveScript): void;
  /** A Document `<Script>` with any other strategy. */
  registerDocumentScript(script: ScriptProps): void;
};

const PAGES_SCRIPT_LOADER_CONTEXT_KEY = Symbol.for("vinext.pagesScriptLoaderContext");

type PagesScriptLoaderContextGlobal = typeof globalThis & {
  [PAGES_SCRIPT_LOADER_CONTEXT_KEY]?: React.Context<PagesScriptLoaderRegistry | null>;
};

function getPagesScriptLoaderContext(): React.Context<PagesScriptLoaderRegistry | null> | null {
  if (typeof React.createContext !== "function") return null;
  const globalState = globalThis as PagesScriptLoaderContextGlobal;
  globalState[PAGES_SCRIPT_LOADER_CONTEXT_KEY] ??=
    React.createContext<PagesScriptLoaderRegistry | null>(null);
  return globalState[PAGES_SCRIPT_LOADER_CONTEXT_KEY];
}

export const PagesScriptLoaderContext: React.Context<PagesScriptLoaderRegistry | null> | null =
  getPagesScriptLoaderContext();

export function usePagesScriptLoader(): PagesScriptLoaderRegistry | null {
  // `use` (unlike useContext) may be called conditionally.
  return PagesScriptLoaderContext ? React.use(PagesScriptLoaderContext) : null;
}

export type PagesScriptLoaderCollector = {
  /** Wraps the page tree. */
  wrap(children: React.ReactNode): React.ReactElement;
  /** Wraps the custom `_document` tree. */
  wrapDocument(children: React.ReactNode): React.ReactElement;
  /**
   * The beforeInteractive scripts for `<head>`, in render order: the page's,
   * then the Document's. Called once, when the head is built; scripts that
   * register later (Suspense content that streams after the head was sent)
   * go to `takeLateScripts`.
   */
  takeHeadScripts(): PagesBeforeInteractiveScript[];
  /** beforeInteractive scripts registered after `takeHeadScripts`. */
  takeLateScripts(): PagesBeforeInteractiveScript[];
  /** The Document's other scripts, for `__NEXT_DATA__.scriptLoader`. */
  getDocumentScripts(): ScriptProps[];
};

function getBeforeInteractiveKey(script: PagesBeforeInteractiveScript): string {
  if (script.id) return `id:${script.id}`;
  if (script.src) return `src:${script.src}`;
  return `inline:${script.content ?? ""}`;
}

export function createPagesScriptLoaderCollector(): PagesScriptLoaderCollector {
  const seen = new Set<string>();
  let headScripts: PagesBeforeInteractiveScript[] | null = [];
  let lateScripts: PagesBeforeInteractiveScript[] = [];
  const documentScripts: ScriptProps[] = [];

  const registerBeforeInteractive = (script: PagesBeforeInteractiveScript) => {
    // A component that suspends renders again when it retries, so the same
    // script can register twice.
    const key = getBeforeInteractiveKey(script);
    if (seen.has(key)) return;
    seen.add(key);
    (headScripts ?? lateScripts).push(script);
  };
  const pageRegistry: PagesScriptLoaderRegistry = {
    document: false,
    registerBeforeInteractive,
    registerDocumentScript() {},
  };
  const documentRegistry: PagesScriptLoaderRegistry = {
    document: true,
    registerBeforeInteractive,
    registerDocumentScript(script) {
      documentScripts.push(script);
    },
  };
  const provide = (value: PagesScriptLoaderRegistry, children: React.ReactNode) =>
    PagesScriptLoaderContext
      ? React.createElement(PagesScriptLoaderContext.Provider, { value }, children)
      : React.createElement(React.Fragment, null, children);

  return {
    wrap: (children) => provide(pageRegistry, children),
    wrapDocument: (children) => provide(documentRegistry, children),
    takeHeadScripts() {
      const scripts = headScripts ?? [];
      headScripts = null;
      return scripts;
    },
    takeLateScripts() {
      const scripts = lateScripts;
      lateScripts = [];
      return scripts;
    },
    getDocumentScripts: () => documentScripts,
  };
}
