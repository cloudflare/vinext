"use client";

/**
 * next/script shim
 *
 * Provides the <Script> component for loading third-party scripts with
 * configurable loading strategies.
 *
 * Strategies:
 *   - "beforeInteractive": rendered as a <script> tag in SSR output
 *   - "afterInteractive" (default): loaded client-side after hydration
 *   - "lazyOnload": deferred until window.load + requestIdleCallback
 *   - "worker": sets type="text/partytown" (requires Partytown setup)
 */
import React, { useEffect, useRef, useState } from "react";
import * as ReactDOM from "react-dom";
import { hasAppNavigationRuntimeBootstrap } from "../client/navigation-runtime.js";
import { safeJsonStringify } from "../server/html.js";
import { fnv1a64 } from "../utils/hash.js";
import { escapeInlineContent } from "./head.js";
import { useScriptNonce } from "./script-nonce-context.js";
import {
  useBeforeInteractiveRegister,
  type BeforeInteractiveInlineScript,
} from "./before-interactive-context.js";
import { usePagesScriptLoader } from "./pages-script-loader.js";
import {
  insertClientStylesheets,
  loadClientScript,
  loadedScripts,
  resolveScriptNonce,
  scheduleLazyOnload,
  stringifyInlineContent,
  type ScriptProps,
} from "./script-loader.js";

export { handleClientScriptLoad, initScriptLoader, type ScriptProps } from "./script-loader.js";

/**
 * Emit `<link rel="stylesheet">` tags during SSR for each entry in
 * `stylesheets` via `ReactDOM.preinit`. React Float hoists these into
 * `<head>` in the streamed HTML. Mirrors the App-Router branch of
 * Next.js's Script component at `.nextjs-ref/packages/next/src/client/script.tsx:309-313`.
 */
function preinitStylesheetsForSSR(stylesheets: string[] | undefined): void {
  if (!stylesheets || stylesheets.length === 0) return;
  if (typeof ReactDOM.preinit !== "function") return;
  for (const href of stylesheets) {
    ReactDOM.preinit(href, { as: "style" });
  }
}

function buildBeforeInteractiveScriptProps(options: {
  src?: string;
  id?: string;
  rest: Record<string, unknown>;
  resolvedNonce?: string;
  dangerouslySetInnerHTML?: { __html: string | TrustedHTML };
}): Record<string, unknown> {
  const scriptProps: Record<string, unknown> = { ...options.rest };
  if (options.src) scriptProps.src = options.src;
  if (options.id) scriptProps.id = options.id;
  if (options.resolvedNonce) {
    scriptProps.nonce = options.resolvedNonce;
  }
  if (options.dangerouslySetInnerHTML) {
    scriptProps.dangerouslySetInnerHTML = {
      __html: escapeInlineContent(
        stringifyInlineContent(options.dangerouslySetInnerHTML.__html),
        "script",
      ),
    };
  }
  // Next.js marks every script it renders or loads with its strategy, after the
  // author's props (pages/_document.tsx getPreNextScripts and
  // getBeforeInteractiveInlineScripts).
  scriptProps["data-nscript"] = "beforeInteractive";
  return scriptProps;
}

/**
 * Extract the inline script content for a `beforeInteractive` Script element
 * with no `src`. Returns `null` when the element has neither a string-shaped
 * `children` value nor a valid `dangerouslySetInnerHTML.__html` payload — in
 * that case the caller should fall through to React's regular rendering path.
 *
 * The returned string is the raw author-supplied JavaScript content. It must
 * never be concatenated into HTML as-is: the hoisted renderer encodes it as
 * HTML-safe JSON (server/before-interactive-head.ts).
 */
function extractBeforeInteractiveInlineContent(
  children: React.ReactNode,
  dangerouslySetInnerHTML?: { __html: string | TrustedHTML },
): string | null {
  if (
    dangerouslySetInnerHTML &&
    stringifyInlineContent(dangerouslySetInnerHTML.__html).length > 0
  ) {
    return stringifyInlineContent(dangerouslySetInnerHTML.__html);
  }
  if (typeof children === "string" && children.length > 0) {
    return children;
  }
  if (Array.isArray(children) && children.every((c) => typeof c === "string")) {
    const joined = (children as string[]).join("");
    return joined.length > 0 ? joined : null;
  }
  return null;
}

/**
 * Identity of a beforeInteractive script, shared by the record the server
 * renders in place and the hydrating client render that must match it. An
 * inline script without an id is keyed by its body.
 */
function createBeforeInteractiveScriptKey(options: {
  id?: string;
  src?: string;
  inlineContent: string | null;
}): string {
  if (options.id) return `id:${options.id}`;
  if (options.src) return `src:${options.src}`;
  return `inline:${fnv1a64(options.inlineContent ?? "")}`;
}

type AppBeforeInteractiveScriptRuntime = (
  scriptKey: string,
  subscription?: {
    src: string;
    onReady?: () => void;
    onError?: (error: unknown) => void;
  },
) => boolean;

/**
 * The App Router bootstrap's record loader, installed before hydration
 * (server/app-before-interactive-runtime.ts). Absent on the server, in the
 * Pages Router, and before the App bootstrap ran.
 */
function getAppBeforeInteractiveScriptRuntime(): AppBeforeInteractiveScriptRuntime | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { __VINEXT_APP_SCRIPT__?: AppBeforeInteractiveScriptRuntime })
    .__VINEXT_APP_SCRIPT__;
}

/**
 * Render Next.js's App Router queue record for a beforeInteractive script, in
 * place: `(self.__next_s=self.__next_s||[]).push([src | 0, props])`
 * (packages/next/src/client/script.tsx, the `appDir` branch). Used for a
 * script the server could not hoist into `<head>` because it first rendered
 * after the shell, and by the hydrating client for the same script, so both
 * renders produce this element. The App Router bootstrap creates the real
 * script from the record. Unlike Next.js, the record's props carry the
 * resolved nonce and the `data-nscript` marker, so the created script runs
 * under the page's CSP and is marked like the hoisted ones.
 */
function renderAppBeforeInteractiveRecord(options: {
  src?: string;
  id?: string;
  rest: Record<string, unknown>;
  resolvedNonce?: string;
  inlineContent: string | null;
  scriptKey: string;
}): React.ReactElement {
  const recordProps: Record<string, unknown> = { ...options.rest };
  if (options.id) recordProps.id = options.id;
  if (options.resolvedNonce) recordProps.nonce = options.resolvedNonce;
  if (!options.src) recordProps.children = options.inlineContent ?? "";
  recordProps["data-nscript"] = "beforeInteractive";

  return React.createElement("script", {
    nonce: options.resolvedNonce,
    // Matches server/app-before-interactive-runtime.ts
    // (BEFORE_INTERACTIVE_RUNTIME_ATTR): the hydrating Script asks the
    // runtime whether this record was server-rendered.
    "data-vinext-before-interactive-runtime": options.scriptKey,
    // The browser hides a nonce from the serialized HTML, so the client may
    // resolve a different one into the record text. The record already ran
    // when the HTML was parsed, and React does not patch script bodies.
    suppressHydrationWarning: true,
    dangerouslySetInnerHTML: {
      __html: `(self.__next_s=self.__next_s||[]).push(${safeJsonStringify([
        options.src ?? 0,
        recordProps,
      ])})`,
    },
  });
}

/**
 * Map of React DOM prop names to their HTML attribute equivalents. Mirrors
 * Next.js's `set-attributes-from-props.ts`:
 *   .nextjs-ref/packages/next/src/client/set-attributes-from-props.ts
 * HTML parses attribute names case-insensitively, so without this translation
 * `className="foo"` round-trips as `classname="foo"` and CSS selectors on
 * `.foo` never match. Same hazard for `htmlFor`/`for`, `httpEquiv`/`http-equiv`,
 * `acceptCharset`/`accept-charset`.
 */
const REACT_TO_HTML_ATTR: Record<string, string> = {
  acceptCharset: "accept-charset",
  className: "class",
  crossOrigin: "crossorigin",
  htmlFor: "for",
  httpEquiv: "http-equiv",
  referrerPolicy: "referrerpolicy",
};

/**
 * Convert the residual `<Script>` props into a plain string-attributes record
 * for the hoisted `<script>` (tag or loader-created element). Drops React-only props
 * (event handlers, children, etc.) and reserved keys already handled by the
 * pre-head-injection emitter (id, nonce). Skips `undefined`/`null` so they
 * round-trip as "attribute absent" rather than `attr="undefined"`.
 *
 * React DOM prop names (className, htmlFor, etc.) are translated to their
 * HTML attribute names so the output parses correctly — see comment on
 * `REACT_TO_HTML_ATTR`.
 */
function collectBeforeInteractiveAttributes(
  rest: Record<string, unknown>,
): Record<string, string | boolean> {
  const RESERVED = new Set([
    "id",
    "nonce",
    "src",
    "children",
    "strategy",
    "dangerouslySetInnerHTML",
    "onLoad",
    "onReady",
    "onError",
    "stylesheets",
  ]);
  const out: Record<string, string | boolean> = {};
  for (const [key, value] of Object.entries(rest)) {
    if (RESERVED.has(key)) continue;
    if (value === undefined || value === null || value === false) continue;
    const attrName = REACT_TO_HTML_ATTR[key] ?? key;
    if (typeof value === "boolean") {
      out[attrName] = true;
      continue;
    }
    if (typeof value === "string" || typeof value === "number") {
      out[attrName] = String(value);
      continue;
    }
    // Skip anything else (functions, objects) — they cannot serialise into an
    // HTML attribute and only the developer-controlled string/boolean shape
    // is expected for native `<script>` attributes here.
  }
  return out;
}

/**
 * The JSON-safe props of a custom `_document` `<Script>`, for
 * `__NEXT_DATA__.scriptLoader`. Next.js serializes the element's props as they
 * are; handlers and other non-JSON values would be dropped (or, for element
 * children, fail to serialize), so only the values the client loader reads
 * are kept.
 */
function toDocumentScriptLoaderItem(
  props: ScriptProps,
  strategy: NonNullable<ScriptProps["strategy"]>,
): ScriptProps {
  const item: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(props)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      item[name] = value;
    }
  }
  if (Array.isArray(props.stylesheets)) {
    item.stylesheets = props.stylesheets.filter((href) => typeof href === "string");
  }
  if (props.dangerouslySetInnerHTML) {
    item.dangerouslySetInnerHTML = {
      __html: stringifyInlineContent(props.dangerouslySetInnerHTML.__html),
    };
  }
  if (Array.isArray(props.children) && props.children.every((c) => typeof c === "string")) {
    item.children = (props.children as string[]).join("");
  }
  // Like Next.js's `handleDocumentScriptLoaderItems`, no strategy means
  // afterInteractive.
  item.strategy = strategy;
  return item as ScriptProps;
}

function Script(props: ScriptProps): React.ReactElement | null {
  const {
    src,
    id,
    strategy = "afterInteractive",
    onLoad,
    onReady,
    onError,
    children,
    dangerouslySetInnerHTML,
    stylesheets,
    ...rest
  } = props;

  const hasMounted = useRef(false);
  const key = id ?? src ?? "";
  const contextualNonce = useScriptNonce();
  const resolvedNonce = resolveScriptNonce(rest.nonce, contextualNonce);
  // Available only during SSR — the provider lives in app-ssr-entry.ts. When
  // missing (Pages Router SSR, raw renderToString, client render) we keep the
  // inline `<script>` element in source order.
  const registerBeforeInteractive = useBeforeInteractiveRegister();
  // Available only during a Pages Router server render (page tree and custom
  // `_document`); see shims/pages-script-loader.ts.
  const pagesScriptLoader = usePagesScriptLoader();
  const isAppRouterClient = typeof window !== "undefined" && hasAppNavigationRuntimeBootstrap();
  const inlineContent =
    strategy === "beforeInteractive" && !src
      ? extractBeforeInteractiveInlineContent(children, dangerouslySetInnerHTML)
      : null;
  const scriptKey =
    strategy === "beforeInteractive"
      ? createBeforeInteractiveScriptKey({ id, src, inlineContent })
      : "";
  // App Router: whether the server rendered this script as an in-place queue
  // record (it first rendered after the shell's head was sent). Hydration
  // must then render the same record element, and the bootstrap's loader
  // reports its load. Read once per mount: the record leaves the DOM with the
  // component, so a remount renders nothing, like a hoisted script.
  const [hasAppRuntimeRecord] = useState(
    () =>
      isAppRouterClient &&
      strategy === "beforeInteractive" &&
      (Boolean(src) || inlineContent !== null) &&
      getAppBeforeInteractiveScriptRuntime()?.(scriptKey) === true,
  );
  // Next.js's Pages `<Script>` reads `getIsSsr()` while rendering: during the
  // hydration render a beforeInteractive script was already emitted by the
  // server, and only one mounted later (a client navigation) loads itself.
  // The Pages bootstrap sets `__NEXT_HYDRATED` once the hydration commit is
  // done, so a component first rendered before that is part of hydration.
  const [isPagesHydrationRender] = useState(
    () => typeof window !== "undefined" && window.__NEXT_HYDRATED !== true,
  );
  if (
    strategy === "beforeInteractive" &&
    typeof window !== "undefined" &&
    !isAppRouterClient &&
    isPagesHydrationRender &&
    key
  ) {
    // `LoadCache.add(id || src)` in Next.js: the server-rendered tag already
    // ran, so later mounts of the same script must not insert it again.
    loadedScripts.add(key);
  }

  // Client path: load scripts via useEffect based on strategy.
  // useEffect never runs during SSR, so it's safe to call unconditionally.
  useEffect(() => {
    if (hasMounted.current) return;
    hasMounted.current = true;

    if (strategy === "beforeInteractive") {
      // The script itself is loaded by Next.js's bootstrap before hydration,
      // but the associated stylesheets still need to land in <head> on the
      // client. ReactDOM.preinit (called inside insertClientStylesheets)
      // dedupes against any SSR-emitted <link rel="stylesheet">, so this is
      // safe even when the server already hoisted them via React Float.
      insertClientStylesheets(stylesheets);
      if (isAppRouterClient) {
        // The App Router bootstrap loaded the script before hydrating: the
        // head ones ran with the document, the in-place records through
        // server/app-before-interactive-runtime.ts, which records both in the
        // load cache. Like Next.js's onReady effect, a cached script fires
        // onReady on every mount. A record that is still loading (a boundary
        // streamed after hydration started) reports its load or failure.
        if (key && loadedScripts.has(key)) {
          onReady?.();
          return;
        }
        if (src && hasAppRuntimeRecord && (onReady || onError)) {
          getAppBeforeInteractiveScriptRuntime()?.(scriptKey, { src, onReady, onError });
        }
        return;
      }
      // Pages Router: during hydration the server-rendered tag has run
      // before the bootstrap, so only `onReady` remains (Next.js's onReady
      // effect fires for a cached script). A script mounted after hydration
      // loads now, as Next.js's `loadScript` does when `getIsSsr()` is false.
      if (isPagesHydrationRender || (key && loadedScripts.has(key))) {
        if (key && loadedScripts.has(key)) onReady?.();
        return;
      }
      loadClientScript(
        {
          src,
          id,
          strategy,
          onLoad,
          onReady,
          onError,
          children,
          dangerouslySetInnerHTML,
          stylesheets,
          ...rest,
        },
        { resolvedNonce, fireReadyWhenAlreadyLoaded: true },
      );
      return;
    }

    // Already loaded — just fire onReady
    if (key && loadedScripts.has(key)) {
      // Stylesheets must still be inserted on subsequent mounts of the same
      // script. loadClientScript handles this for the fresh-load path; the
      // already-loaded shortcut needs it explicitly.
      insertClientStylesheets(stylesheets);
      onReady?.();
      return;
    }

    const load = () => {
      if (key && loadedScripts.has(key)) {
        onReady?.();
        return;
      }

      loadClientScript(
        {
          src,
          id,
          strategy,
          onLoad,
          onReady,
          onError,
          children,
          dangerouslySetInnerHTML,
          stylesheets,
          ...rest,
        },
        { resolvedNonce, fireReadyWhenAlreadyLoaded: true },
      );
    };

    if (strategy === "lazyOnload") {
      scheduleLazyOnload(load);
    } else {
      // "afterInteractive" (default), "worker"
      load();
    }
  }, [
    src,
    id,
    strategy,
    onLoad,
    onReady,
    onError,
    children,
    dangerouslySetInnerHTML,
    stylesheets,
    key,
    resolvedNonce,
    rest,
    isAppRouterClient,
    isPagesHydrationRender,
    hasAppRuntimeRecord,
    scriptKey,
  ]);

  // SSR path: only "beforeInteractive" renders a <script> tag server-side
  if (typeof window === "undefined") {
    if (pagesScriptLoader?.document) {
      // A custom `_document` renders its scripts nowhere in place. Like
      // Next.js's `handleDocumentScriptLoaderItems`, beforeInteractive ones
      // are emitted in <head> with the page's, and the rest become
      // `__NEXT_DATA__.scriptLoader`, which the client loads (stylesheets
      // included) before hydrating.
      if (strategy === "beforeInteractive") {
        if (src || inlineContent !== null) {
          pagesScriptLoader.registerBeforeInteractive({
            id,
            src: src ?? undefined,
            content: inlineContent ?? undefined,
            nonce: resolvedNonce,
            attributes: collectBeforeInteractiveAttributes(rest),
            defer: typeof rest.defer === "boolean" ? rest.defer : undefined,
          });
        }
      } else {
        pagesScriptLoader.registerDocumentScript(toDocumentScriptLoaderItem(props, strategy));
      }
      return null;
    }

    // Emit associated stylesheets as <link rel="stylesheet"> via React Float.
    // ReactDOM.preinit dedupes across mounts and hoists the link into <head>
    // regardless of strategy — matches Next.js's app-router branch at
    // `.nextjs-ref/packages/next/src/client/script.tsx:309-313`.
    preinitStylesheetsForSSR(stylesheets);

    if (strategy === "beforeInteractive" && pagesScriptLoader) {
      // Pages Router page tree: Next.js registers the script through
      // `updateScripts` and `_document`'s <Head> emits it (and, for `src`,
      // its preload link) ahead of the framework scripts. Rendering it in
      // place would run it in the middle of the body instead.
      if (src || inlineContent !== null) {
        pagesScriptLoader.registerBeforeInteractive({
          id,
          src: src ?? undefined,
          content: inlineContent ?? undefined,
          nonce: resolvedNonce,
          attributes: collectBeforeInteractiveAttributes(rest),
          defer: typeof rest.defer === "boolean" ? rest.defer : undefined,
        });
      }
      return null;
    }

    // React Float preload — emits <link rel="preload" as="script" /> in <head>
    // so the script is fetched while HTML streams. Mirrors Next.js's App Router
    // behavior at .nextjs-ref/packages/next/src/client/script.tsx:298-376:
    //   - afterInteractive with src: preload only (no <script> tag in SSR)
    //   - beforeInteractive with src: preload + <script> tag
    //   - inline scripts (no src): no preload
    // Calling ReactDOM.preload during SSR is safe in both routers; React only
    // hoists the link when it has a real <head> to hoist into.
    if (
      src &&
      typeof ReactDOM.preload === "function" &&
      (strategy === "afterInteractive" || strategy === "beforeInteractive")
    ) {
      const integrity = typeof rest.integrity === "string" ? rest.integrity : undefined;
      const crossOrigin =
        rest.crossOrigin === "anonymous" || rest.crossOrigin === "use-credentials"
          ? rest.crossOrigin
          : undefined;
      const preloadOptions: ReactDOM.PreloadOptions = {
        as: "script",
        crossOrigin,
      };
      if (resolvedNonce !== undefined) {
        preloadOptions.nonce = resolvedNonce;
      }
      if (integrity !== undefined) {
        preloadOptions.integrity = integrity;
      }
      ReactDOM.preload(src, preloadOptions);
    }

    if (strategy === "beforeInteractive") {
      // beforeInteractive scripts need to run BEFORE any stylesheets,
      // modulepreload links, or other resource hints React Float hoists into
      // <head>. React Fizz emits user-rendered head children AFTER the hoisted
      // resources, so leaving the script in source order breaks the no-flash
      // dark-mode pattern. We instead capture the script through
      // BeforeInteractiveContext and the SSR pipeline emits it immediately
      // after `<head>` opens — guaranteeing it precedes every React-emitted
      // hint in the streamed HTML.
      //
      // Both inline (children/dangerouslySetInnerHTML) and external (src)
      // scripts are registered, mirroring Next.js which routes inline and src
      // beforeInteractive scripts equally through the App Router runtime
      // (.nextjs-ref/packages/next/src/client/script.tsx — the `(self.__next_s=
      // ...).push([0|src, …])` branch).
      if ((src || inlineContent !== null) && registerBeforeInteractive) {
        const registered: BeforeInteractiveInlineScript = {
          id,
          src: src ?? undefined,
          // Raw content: the hoisted renderer encodes it as HTML-safe JSON
          // (see server/before-interactive-head.ts). src scripts have no
          // inline body.
          content: inlineContent ?? undefined,
          nonce: resolvedNonce,
          attributes: collectBeforeInteractiveAttributes(rest),
        };
        // After the shell's head was sent, the pipeline cannot hoist the
        // script any more; render Next.js's queue record in place, which the
        // App Router bootstrap loads (server/app-before-interactive-runtime.ts).
        if (registerBeforeInteractive(registered) === "app-runtime") {
          return renderAppBeforeInteractiveRecord({
            src,
            id,
            rest,
            resolvedNonce,
            inlineContent,
            scriptKey,
          });
        }
        return null;
      }

      return React.createElement(
        "script",
        buildBeforeInteractiveScriptProps({
          src,
          id,
          rest,
          resolvedNonce,
          dangerouslySetInnerHTML,
        }),
        children,
      );
    }
    // Other strategies don't render during SSR
    return null;
  }

  if (strategy === "beforeInteractive") {
    // Pages Router: the server emitted the script in <head> (see the
    // pagesScriptLoader branch above), and a script mounted after hydration
    // loads itself from the effect, so the tree holds nothing here, as in
    // Next.js.
    if (!isAppRouterClient) return null;

    // On the client, suppress the `<script>` render for any beforeInteractive
    // Script in App Router pages — inline AND external `src`. The pre-head
    // splice in app-ssr-entry/app-ssr-stream already put the tag in the DOM
    // (the SSR registration condition above mirrors this exactly), so rendering
    // it again would duplicate the script (double execution) or cause a
    // hydration mismatch (positions differ). We detect "App Router" via the
    // navigation runtime that the App Router bootstrap installs before
    // calling hydrateRoot — it is the most reliable runtime signal we can read
    // from inside a `"use client"` shim.
    //
    // A script the server rendered as an in-place queue record (see the SSR
    // branch) hydrates as that same record element instead.
    if (hasAppRuntimeRecord) {
      return renderAppBeforeInteractiveRecord({
        src,
        id,
        rest,
        resolvedNonce,
        inlineContent,
        scriptKey,
      });
    }
    if (src || inlineContent !== null) {
      return null;
    }

    return React.createElement(
      "script",
      buildBeforeInteractiveScriptProps({
        src,
        id,
        rest,
        resolvedNonce,
        dangerouslySetInnerHTML,
      }),
      children,
    );
  }

  // The component itself renders nothing — scripts are injected imperatively
  return null;
}

export default Script;
