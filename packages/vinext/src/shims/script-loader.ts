/**
 * Imperative script loading for next/script, like Next.js's
 * `packages/next/src/client/script.tsx` loader half.
 *
 * Kept apart from the `<Script>` component so the Pages Router bootstrap can
 * run `initScriptLoader(__NEXT_DATA__.scriptLoader)` without loading the
 * component: next/router and the `<Script>` shim import this one module, so
 * they share the load cache.
 */
import type React from "react";
import * as ReactDOM from "react-dom";

export type ScriptProps = React.ScriptHTMLAttributes<HTMLScriptElement> & {
  /** Script source URL */
  src?: string;
  /** Loading strategy. Default: "afterInteractive" */
  strategy?: "beforeInteractive" | "afterInteractive" | "lazyOnload" | "worker";
  /** Unique identifier for the script */
  id?: string;
  /** Called when the script has loaded */
  onLoad?: (e: unknown) => void;
  /** Called when the script is ready (after load, and on every re-render if already loaded) */
  onReady?: () => void;
  /** Called on script load error */
  onError?: (e: unknown) => void;
  /** Inline script content */
  children?: React.ReactNode;
  /** Script type attribute */
  type?: string;
  /** Async attribute */
  async?: boolean;
  /** Defer attribute */
  defer?: boolean;
  /** Crossorigin attribute */
  crossOrigin?: React.ScriptHTMLAttributes<HTMLScriptElement>["crossOrigin"];
  /** Nonce for CSP */
  nonce?: string;
  /** Integrity hash */
  integrity?: string;
  /**
   * Associated stylesheets to load alongside the script. Emitted as
   * `<link rel="stylesheet" href="...">` on SSR (via `ReactDOM.preinit`)
   * and inserted into `<head>` on the client load path.
   *
   * Mirrors Next.js App Router behaviour at
   * `.nextjs-ref/packages/next/src/client/script.tsx` (`insertStylesheets`
   * and the `appDir` block).
   */
  stylesheets?: string[];
};

// Track scripts that have already been loaded (by id or src), plus the load of
// every remote script inserted so far. Like Next.js's ScriptCache, a load is
// kept after it settles, so a same-src script under another id (mounted while
// the first loads, or later) subscribes to it instead of inserting a copy.
// The App Router bootstrap records its beforeInteractive loads here too
// (server/app-before-interactive-runtime.ts), so an afterInteractive Script
// for the same src waits for that load instead of inserting a second copy.
export const loadedScripts = new Set<string>();
export const scriptCache = new Map<string, Promise<Event>>();

function getClientAutoNonce(): string | undefined {
  if (typeof document === "undefined") return undefined;

  const existingNonceElement = document.querySelector("[nonce]");
  if (!existingNonceElement) return undefined;

  // `HTMLElement` is not defined in some SSR/edge runtimes that polyfill
  // `document` but stop short of the full DOM surface. Guarding the
  // constructor before `instanceof` keeps SSR from crashing in those hosts;
  // when the constructor *is* present we still prefer the typed `.nonce`
  // property because browsers strip the `nonce` attribute from serialised
  // HTML for CSP reasons.
  if (typeof HTMLElement !== "undefined" && existingNonceElement instanceof HTMLElement) {
    return existingNonceElement.nonce || existingNonceElement.getAttribute("nonce") || undefined;
  }

  return existingNonceElement.getAttribute("nonce") || undefined;
}

export function resolveScriptNonce(
  explicitNonce: unknown,
  contextualNonce?: string,
): string | undefined {
  if (typeof explicitNonce === "string" && explicitNonce.length > 0) {
    return explicitNonce;
  }

  if (typeof contextualNonce === "string" && contextualNonce.length > 0) {
    return contextualNonce;
  }

  if (typeof window === "undefined") {
    return undefined;
  }

  return getClientAutoNonce();
}

/**
 * Insert `<link rel="stylesheet">` tags into `document.head` for each entry
 * in `stylesheets`. Used by the imperative client-side load path
 * (`handleClientScriptLoad`) when `ReactDOM.preinit` is not available
 * (e.g. pre-Float React or hosts that strip it). Mirrors Next.js's
 * `insertStylesheets` Pages-Router fallback at
 * `.nextjs-ref/packages/next/src/client/script.tsx:48-59`.
 *
 * The `ReactDOM.preinit` path is preferred where available — it dedupes
 * across mounts and respects React Float's hoisting order. This DOM
 * fallback is best-effort: no dedupe, no ordering guarantee.
 */
export function insertClientStylesheets(stylesheets: string[] | undefined): void {
  if (!stylesheets || stylesheets.length === 0) return;
  if (typeof document === "undefined") return;

  // Prefer ReactDOM.preinit when available — it dedupes via React Float
  // and matches Next.js's app-router behaviour.
  if (typeof ReactDOM.preinit === "function") {
    for (const href of stylesheets) {
      ReactDOM.preinit(href, { as: "style" });
    }
    return;
  }

  const head = document.head;
  if (!head) return;
  for (const href of stylesheets) {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.type = "text/css";
    link.href = href;
    head.appendChild(link);
  }
}

export function stringifyInlineContent(value: string | TrustedHTML): string {
  // TrustedHTML is intentionally stringified at the DOM boundary, matching
  // React's dangerouslySetInnerHTML contract.
  // oxlint-disable-next-line typescript/no-base-to-string
  return String(value);
}

function setBooleanScriptAttribute(el: HTMLScriptElement, attr: string, value: unknown): boolean {
  const enabled = value !== false && value !== "false" && Boolean(value);

  switch (attr) {
    case "async":
      el.async = enabled;
      break;
    case "defer":
      el.defer = enabled;
      break;
    case "noModule":
    case "nomodule":
      el.noModule = enabled;
      break;
    default:
      return false;
  }

  if (!enabled) {
    // Dynamic script elements start in the browser's force-async state.
    // Setting and removing the attribute mirrors Next.js and clears that state.
    el.setAttribute(attr, "");
    el.removeAttribute(attr);
  }

  return true;
}

export function setScriptAttributes(el: HTMLScriptElement, rest: Record<string, unknown>): void {
  for (const [attr, value] of Object.entries(rest)) {
    // The body is set by the caller (`text`/`innerHTML`), never as an
    // attribute: App Router runtime records carry inline bodies in
    // `children`, like Next.js's `(self.__next_s=...).push([0, props])`.
    if (attr === "dangerouslySetInnerHTML" || attr === "children") continue;
    if (value === undefined) continue;
    if (setBooleanScriptAttribute(el, attr, value)) continue;
    if (attr === "className" && typeof value === "string") {
      el.setAttribute("class", value);
    } else if (typeof value === "string" || typeof value === "number") {
      el.setAttribute(attr, String(value));
    } else if (typeof value === "boolean" && value) {
      el.setAttribute(attr, "");
    }
  }
}

export function loadClientScript(
  props: ScriptProps,
  options: {
    resolvedNonce?: string;
    fireReadyWhenAlreadyLoaded: boolean;
  },
): void {
  const {
    src,
    id,
    onLoad,
    onReady,
    onError,
    strategy = "afterInteractive",
    children,
    dangerouslySetInnerHTML,
    stylesheets,
    ...rest
  } = props;
  if (typeof window === "undefined") return;

  // Insert associated stylesheets into <head> regardless of whether the
  // script was already loaded — the script's onReady handlers may already
  // assume the stylesheet is present. `insertClientStylesheets` dedupes
  // via ReactDOM.preinit where available.
  insertClientStylesheets(stylesheets);

  const key = id ?? src ?? "";
  if (key && loadedScripts.has(key)) {
    if (options.fireReadyWhenAlreadyLoaded) {
      onReady?.();
    }
    return;
  }

  if (src) {
    const existingLoad = scriptCache.get(src);
    if (existingLoad) {
      void existingLoad.then(
        (event) => {
          if (key) loadedScripts.add(key);
          onLoad?.(event);
          onReady?.();
        },
        (event) => onError?.(event),
      );
      return;
    }
  }

  const el = document.createElement("script");
  if (src) el.src = src;
  if (id) el.id = id;

  setScriptAttributes(el, rest);
  // Next.js marks every script its loader inserts with the strategy that
  // inserted it (`data-nscript`), after the author's attributes.
  el.setAttribute("data-nscript", strategy);
  if (options.resolvedNonce && !el.getAttribute("nonce")) {
    el.setAttribute("nonce", options.resolvedNonce);
  }

  if (strategy === "worker") {
    el.setAttribute("type", "text/partytown");
  }

  const markLoaded = () => {
    if (key) loadedScripts.add(key);
    onReady?.();
  };

  if (dangerouslySetInnerHTML?.__html) {
    // Intentional: mirrors the Next.js <Script> API where dangerouslySetInnerHTML
    // is developer-supplied inline script content (not user input). The prop name
    // itself signals developer awareness of the XSS risk, consistent with React's
    // design. User-supplied data must never flow into this prop.
    el.innerHTML = stringifyInlineContent(dangerouslySetInnerHTML.__html);
    markLoaded();
  } else if (children && typeof children === "string") {
    el.textContent = children;
    markLoaded();
  } else if (src) {
    const loadPromise = new Promise<Event>((resolve, reject) => {
      el.addEventListener("load", (event) => {
        resolve(event);
        if (key) loadedScripts.add(key);
        onLoad?.(event);
        onReady?.();
      });
      el.addEventListener("error", (event) => {
        reject(event);
        onError?.(event);
      });
    });
    // Subscribers attach their own handlers; this only keeps a failed load
    // from surfacing as an unhandled rejection.
    loadPromise.catch(() => undefined);
    scriptCache.set(src, loadPromise);
  }

  document.body.appendChild(el);
}

/**
 * Run `load` once the page has loaded and the browser is idle, as Next.js
 * does for `lazyOnload` scripts.
 */
export function scheduleLazyOnload(load: () => void): void {
  const scheduleIdle = () => {
    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(load);
    } else {
      setTimeout(load, 1);
    }
  };
  if (document.readyState === "complete") {
    scheduleIdle();
  } else {
    window.addEventListener("load", scheduleIdle);
  }
}

/**
 * Load a script imperatively (outside of React). Like Next.js, a
 * `lazyOnload` script waits for the page load and an idle period; every
 * other strategy loads now.
 */
export function handleClientScriptLoad(props: ScriptProps): void {
  const load = () =>
    loadClientScript(props, {
      resolvedNonce: resolveScriptNonce(props.nonce),
      fireReadyWhenAlreadyLoaded: false,
    });
  if (props.strategy === "lazyOnload" && typeof window !== "undefined") {
    scheduleLazyOnload(load);
    return;
  }
  load();
}

/**
 * Load the scripts a custom `_document` declared (`__NEXT_DATA__.scriptLoader`)
 * and record the server-rendered `beforeInteractive` scripts as loaded, so a
 * `<Script>` for the same id or src never inserts them again. Next.js runs
 * this from its Pages bootstrap before hydrating
 * (`initScriptLoader` / `addBeforeInteractiveToCache` in client/script.tsx).
 */
export function initScriptLoader(scripts: readonly ScriptProps[]): void {
  for (const script of scripts) {
    handleClientScriptLoad(script);
  }
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
  for (const script of document.querySelectorAll('[data-nscript="beforeInteractive"]')) {
    const key = script.id || script.getAttribute("src");
    if (key) loadedScripts.add(key);
  }
}
