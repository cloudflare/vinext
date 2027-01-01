/**
 * next/dynamic shim
 *
 * SSR-safe dynamic imports. On the server, uses React.lazy so that
 * renderToReadableStream suspends until the dynamically-imported component is
 * available. On the client, also uses React.lazy for code splitting. As in
 * the Next.js App Router, a Suspense boundary is added only for `ssr: false`
 * or an explicit `loading` component. Other trees (Pages Router) keep it.
 *
 * Works in RSC, SSR, and client environments:
 * - RSC: Uses React.lazy (available in React 19.x react-server).
 *   Falls back to async component pattern if a future React version
 *   strips lazy from react-server.
 * - SSR: React.lazy (renderToReadableStream suspends)
 * - Client: React.lazy (standard code splitting)
 *
 * Supports:
 * - dynamic(import('./Component'))
 * - dynamic(() => import('./Component'))
 * - dynamic({ loader })
 * - dynamic(() => import('./Component'), { loading: () => <Spinner /> })
 * - dynamic(() => import('./Component'), { ssr: false })
 */
import React, { type ComponentType } from "react";
import { useIsAppRouterTree } from "./app-router-tree-context.js";
import { DynamicPreloadChunks } from "./dynamic-preload-chunks.js";
import {
  cleanupInlineCssDuplicateLinks,
  resolveDynamicSharedStyleHrefs,
  resolveDynamicStyleHrefs,
} from "./dynamic-style-helpers.js";
import type {
  DynamicOptions,
  DynamicOptionsLoadingProps,
  LoadableComponent,
  LoadableFn,
  LoadableGeneratedOptions,
  LoadableOptions,
  Loader,
  LoaderComponent,
  LoaderMap,
} from "@vinext/types/next/upstream/dynamic";

export type {
  DynamicOptions,
  DynamicOptionsLoadingProps,
  LoadableComponent,
  LoadableFn,
  LoadableGeneratedOptions,
  LoadableOptions,
  Loader,
  LoaderComponent,
  LoaderMap,
};

type ComponentModule<P = {}> = { default: ComponentType<P> };
type LoaderFn<P> = () => LoaderComponent<P>;

type DynamicInput<P> = DynamicOptions<P> | Loader<P>;
type VinextLoadableModules = string[] | ((this: void) => LoaderMap);

const noopRetry = () => {};

function createDynamicLoadingProps(
  overrides: Partial<DynamicOptionsLoadingProps> = {},
): DynamicOptionsLoadingProps {
  return {
    error: null,
    isLoading: true,
    pastDelay: true,
    retry: noopRetry,
    timedOut: false,
    ...overrides,
  };
}

function hasDefaultExport<P>(
  mod: ComponentModule<P> | ComponentType<P>,
): mod is ComponentModule<P> {
  return (typeof mod === "object" || typeof mod === "function") && mod !== null && "default" in mod;
}

function normalizeLoader<P>(loader: Loader<P>): LoaderFn<P> {
  if (typeof loader === "function") {
    return loader;
  }
  return () => loader;
}

function normalizeDynamicOptions<P>(
  dynamicInput: DynamicInput<P>,
  options?: DynamicOptions<P>,
): DynamicOptions<P> {
  let normalizedOptions: DynamicOptions<P>;

  if (dynamicInput instanceof Promise || typeof dynamicInput === "function") {
    normalizedOptions = { loader: normalizeLoader(dynamicInput) };
  } else {
    normalizedOptions = dynamicInput;
  }

  return {
    ...normalizedOptions,
    ...options,
  };
}

type ShareLoad = <T>(load: Promise<T>) => Promise<T>;

function createLazyComponent<P>(loader: LoaderFn<P>, share: ShareLoad = (load) => load) {
  return React.lazy(() =>
    share(
      (async () => {
        const mod = await loader();
        if (hasDefaultExport(mod)) return mod;
        return { default: mod };
      })(),
    ),
  );
}

// Installed by server/isolate-shared-promise.ts; keep the key in sync.
const SHARE_ISOLATE_PROMISE_KEY = Symbol.for("vinext.shareIsolatePromise");

/**
 * The server React.lazy is created once per dynamic() call, so every request
 * in the isolate renders the same load. On Workers, the request that starts it
 * owns its I/O; if that request is canceled first, the load never settles and
 * every later render of the component hangs. The server installs
 * `shareIsolatePromise` on a global symbol, which keeps the starting request
 * alive until the load settles, without this shim importing request state.
 */
const shareServerLoad: ShareLoad = (load) => {
  const share = (globalThis as { [SHARE_ISOLATE_PROMISE_KEY]?: ShareLoad })[
    SHARE_ISOLATE_PROMISE_KEY
  ];
  return share ? share(load) : load;
};

function useRetryableLazyComponent<P>(
  loader: LoaderFn<P>,
  initialLazyComponent: ReturnType<typeof createLazyComponent<P>>,
) {
  const [LazyComponent, setLazyComponent] = React.useState(() => initialLazyComponent);
  const [retryKey, setRetryKey] = React.useState(0);
  const retry = React.useCallback(() => {
    setLazyComponent(() => createLazyComponent(loader));
    setRetryKey((key) => key + 1);
  }, [loader]);
  return { LazyComponent, retry, retryKey };
}

function createElementWithProps<P>(Component: ComponentType<P>, props: P): React.ReactElement {
  return React.createElement(Component as ComponentType<object>, props as object);
}

type DynamicErrorBoundaryProps = {
  fallback: ComponentType<DynamicOptionsLoadingProps>;
  retry: () => void;
  resetKey: number;
  children?: React.ReactNode;
};

type DynamicErrorBoundaryState = {
  error: Error | null;
  resetKey: number;
};

/**
 * Lightweight error boundary that renders the loading component with the error
 * when a dynamic() loader rejects, as the Pages Router's react-loadable does by
 * passing `error` to `loading`. App Router trees never get it: Next.js's App
 * Router next/dynamic is React.lazy inside Suspense with no boundary of its own,
 * so loader and render errors reach the nearest error.tsx.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/shared/lib/lazy-dynamic/loadable.tsx
 *
 * Lazily created because React.Component is not available in the RSC environment
 * (server components use a slimmed-down React that doesn't include class components).
 */
let DynamicErrorBoundary: ComponentType<DynamicErrorBoundaryProps> | null | undefined;
function getDynamicErrorBoundary() {
  if (DynamicErrorBoundary) return DynamicErrorBoundary;
  if (!React.Component) return null;
  DynamicErrorBoundary = class extends (React.Component<
    DynamicErrorBoundaryProps,
    DynamicErrorBoundaryState
  >) {
    constructor(props: DynamicErrorBoundaryProps) {
      super(props);
      this.state = { error: null, resetKey: props.resetKey };
    }
    static getDerivedStateFromProps(
      props: DynamicErrorBoundaryProps,
      state: DynamicErrorBoundaryState,
    ) {
      if (props.resetKey !== state.resetKey) {
        return { error: null, resetKey: props.resetKey };
      }
      return null;
    }
    static getDerivedStateFromError(error: unknown) {
      return { error: error instanceof Error ? error : new Error(String(error)) };
    }
    render() {
      if (this.state.error) {
        return React.createElement(
          this.props.fallback,
          createDynamicLoadingProps({
            isLoading: false,
            error: this.state.error,
            retry: this.props.retry,
          }),
        );
      }
      return this.props.children;
    }
  };
  return DynamicErrorBoundary;
}

// Detect server vs client
const isServer = typeof window === "undefined";

// useSyncExternalStore reads the server snapshot while hydrating and the client
// snapshot otherwise, which tells a hydrating mount from a client-only one.
const subscribeNoop = () => () => {};
const getClientSnapshot = () => true;
const getServerSnapshot = () => false;

/**
 * The element tree around an SSR-enabled dynamic() component. `stylePreloads`
 * renders `DynamicPreloadChunks` (`assets: "styles"`) on both server and
 * client (returning `null` on Pages Router clients), while `scriptPreloads` is
 * server-only (an empty slot on the client), so both sides keep the same tree
 * shape and `useId` values inside the dynamic component match on hydration.
 *
 * Match Next.js App Router Loadable: the component only gets a Suspense
 * boundary when it has a `loading` component. Without one, the lazy component
 * suspends up to the nearest parent boundary, so the server shell waits for
 * the import instead of flushing an empty boundary and streaming the
 * component in after first paint. Other trees always get the boundary.
 *
 * React hoists the preload links out of place, but a hoisted <link> right
 * after a text node leaves a `<!-- -->` separator behind. Next.js avoids it by
 * hinting scripts with ReactDOM.preload(), which renders nothing. vinext
 * renders real modulepreload links (preloadModule() drops the nonce and
 * fetchPriority), so they go where text rarely precedes them: first inside the
 * boundary, or after the content when there is no boundary (a component whose
 * output ends in text still gets a separator after it). Stylesheets stay
 * before the boundary: a precedence stylesheet inside it makes React outline
 * the boundary even when its content is already resolved, and rendering them
 * ahead of the content keeps their nonce when the content links the same CSS.
 * A dynamic component with CSS right after text therefore still gets the
 * separator.
 */
function createDynamicBoundary(
  fallback: React.ReactNode,
  content: React.ReactNode,
  preloadModuleIds: readonly string[] | undefined,
  preloadCss: readonly string[] | undefined,
  preloadSharedCss: readonly string[] | undefined,
  hasBoundary: boolean,
): React.ReactElement {
  const stylePreloads = React.createElement(DynamicPreloadChunks, {
    moduleIds: preloadModuleIds,
    css: preloadCss,
    sharedCss: preloadSharedCss,
    assets: "styles",
  });
  const scriptPreloads = isServer
    ? React.createElement(DynamicPreloadChunks, {
        moduleIds: preloadModuleIds,
        assets: "scripts",
      })
    : null;
  if (!hasBoundary) {
    return React.createElement(React.Fragment, null, stylePreloads, content, scriptPreloads);
  }
  return React.createElement(
    React.Fragment,
    null,
    stylePreloads,
    React.createElement(React.Suspense, { fallback }, scriptPreloads, content),
  );
}

/**
 * Retained for the Pages Router render pipeline, which calls this before
 * rendering. Dynamic imports now use React.lazy, so there is no
 * separate preload work to await.
 */
export function flushPreloads(): Promise<void[]> {
  return Promise.resolve([]);
}

function dynamic<P = {}>(
  dynamicInput: DynamicInput<P>,
  options?: DynamicOptions<P>,
): ComponentType<P> {
  const normalizedOptions = normalizeDynamicOptions(dynamicInput, options);
  const {
    loader: dynamicLoader,
    loadableGenerated,
    loading: LoadingComponent,
    ssr = true,
  } = normalizedOptions;
  if (dynamicLoader && typeof dynamicLoader === "object" && !(dynamicLoader instanceof Promise)) {
    throw new Error("next/dynamic loader maps are not supported by vinext");
  }
  const loader = dynamicLoader ? normalizeLoader(dynamicLoader) : () => Promise.resolve(() => null);
  // vinext's transform emits the already-resolved module id array, while
  // Next's public type also permits the legacy modules() loader map.
  const loadableMeta = loadableGenerated as unknown as
    | {
        modules?: VinextLoadableModules;
        css?: readonly string[];
        sharedCss?: readonly string[];
      }
    | undefined;
  const generatedModules = loadableMeta?.modules;
  const preloadCss = loadableMeta?.css;
  const preloadSharedCss = loadableMeta?.sharedCss;
  const optionModules = (normalizedOptions as unknown as { modules?: VinextLoadableModules })
    .modules;
  const configuredModules = generatedModules ?? optionModules;
  const preloadModuleIds =
    typeof configuredModules === "function" ? Object.keys(configuredModules()) : configuredModules;

  const clientLoader: LoaderFn<P> = isServer
    ? loader
    : () =>
        Promise.resolve(loader()).finally(() => {
          const hrefs = resolveDynamicStyleHrefs(preloadModuleIds, preloadCss);
          cleanupInlineCssDuplicateLinks(hrefs);
        });

  // ssr: false — render nothing on the server, lazy-load on client
  if (!ssr) {
    if (isServer) {
      // On the server (SSR or RSC), just render the loading state or nothing
      const SSRFalse = (_props: P) =>
        LoadingComponent
          ? // pastDelay must be true here to match (a) the client's first/pre-mount
            // render (ClientSSRFalse uses createDynamicLoadingProps, which defaults
            // pastDelay to true) and (b) Next.js App Router, which always renders the
            // loading fallback with pastDelay=true on both server and client. Hardcoding
            // false produced a hydration mismatch for loading components that branch on
            // pastDelay, e.g. `if (!pastDelay) return null` (issue 1967).
            React.createElement(LoadingComponent, createDynamicLoadingProps())
          : null;
      SSRFalse.displayName = "DynamicSSRFalse";
      return SSRFalse;
    }

    const InitialLazyComponent = createLazyComponent(clientLoader);

    const ClientSSRFalse = (props: P) => {
      const isAppRouterTree = useIsAppRouterTree();
      // Keep the first hydration render equal to the server's loading fallback,
      // then re-render on the client. A component mounted outside hydration (a
      // client navigation) renders the lazy component in the same render, as
      // Next.js does, so a module that is already loaded commits with the page
      // inside the navigation's transition instead of after React's Suspense
      // fallback throttle.
      const mounted = React.useSyncExternalStore(
        subscribeNoop,
        getClientSnapshot,
        getServerSnapshot,
      );
      const { LazyComponent, retry, retryKey } = useRetryableLazyComponent(
        clientLoader,
        InitialLazyComponent,
      );

      if (!mounted) {
        return LoadingComponent
          ? React.createElement(LoadingComponent, createDynamicLoadingProps({ retry }))
          : null;
      }

      const fallback = LoadingComponent
        ? React.createElement(LoadingComponent, createDynamicLoadingProps({ retry }))
        : null;
      const stylePreloads = React.createElement(DynamicPreloadChunks, {
        moduleIds: preloadModuleIds,
        css: preloadCss,
        sharedCss: preloadSharedCss,
        assets: "styles",
      });
      const lazyElement = createElementWithProps(LazyComponent, props);
      let content: React.ReactNode = lazyElement;
      if (LoadingComponent && !isAppRouterTree) {
        const ErrorBoundary = getDynamicErrorBoundary();
        if (ErrorBoundary) {
          content = React.createElement(
            ErrorBoundary,
            { fallback: LoadingComponent, retry, resetKey: retryKey },
            lazyElement,
          );
        }
      }
      return React.createElement(
        React.Fragment,
        null,
        stylePreloads,
        React.createElement(React.Suspense, { fallback }, content),
      );
    };

    ClientSSRFalse.displayName = "DynamicClientSSRFalse";
    return ClientSSRFalse;
  }

  // SSR-enabled path
  if (isServer) {
    // Defensive fallback: if a future React version strips React.lazy from the
    // react-server condition, fall back to an async component pattern.
    // In React 19.x, React.lazy IS available in react-server, so this branch
    // does not execute — it exists for forward compatibility only.
    if (typeof React.lazy !== "function") {
      const AsyncServerDynamic = async (props: P) => {
        // Note: LoadingComponent is not used here — in the RSC environment,
        // async components suspend natively and parent <Suspense> boundaries
        // provide loading states. Error handling also defers to the nearest
        // error boundary in the component tree.
        const mod = await loader();
        const Component =
          "default" in mod
            ? (mod as { default: ComponentType<P> }).default
            : (mod as ComponentType<P>);
        return createElementWithProps(Component, props);
      };
      AsyncServerDynamic.displayName = "DynamicAsyncServer";
      // Cast is safe: async components are natively supported by the RSC renderer,
      // but TypeScript's ComponentType<P> doesn't account for async return types.
      return AsyncServerDynamic as unknown as ComponentType<P>;
    }

    // SSR path: Use React.lazy so that renderToReadableStream can suspend
    // until the dynamically-imported component is available.
    const LazyServer = createLazyComponent(loader, shareServerLoad);

    const ServerDynamic = (props: P) => {
      const isAppRouterTree = useIsAppRouterTree();
      const fallback = LoadingComponent
        ? React.createElement(LoadingComponent, createDynamicLoadingProps())
        : null;
      const lazyElement = createElementWithProps(LazyServer, props);
      // Outside the App Router, loader rejections render the loading
      // component with the error, as react-loadable does.
      let content: React.ReactNode = lazyElement;
      if (LoadingComponent && !isAppRouterTree) {
        const ErrorBoundary = getDynamicErrorBoundary();
        if (ErrorBoundary) {
          content = React.createElement(
            ErrorBoundary,
            { fallback: LoadingComponent, retry: noopRetry, resetKey: 0 },
            lazyElement,
          );
        }
      }
      const resolvedPreloadCss =
        preloadCss && preloadCss.length > 0
          ? preloadCss
          : (() => {
              const hrefs = resolveDynamicStyleHrefs(preloadModuleIds);
              return hrefs.length > 0 ? hrefs : undefined;
            })();
      const resolvedPreloadSharedCss = resolveDynamicSharedStyleHrefs(
        resolvedPreloadCss,
        preloadSharedCss,
      );
      return createDynamicBoundary(
        fallback,
        content,
        preloadModuleIds,
        resolvedPreloadCss,
        resolvedPreloadSharedCss,
        LoadingComponent != null || !isAppRouterTree,
      );
    };

    ServerDynamic.displayName = "DynamicServer";
    return ServerDynamic;
  }

  const InitialLazyComponent = createLazyComponent(clientLoader);

  const ClientDynamic = (props: P) => {
    const { LazyComponent, retry, retryKey } = useRetryableLazyComponent(
      clientLoader,
      InitialLazyComponent,
    );
    const isAppRouterTree = useIsAppRouterTree();
    const fallback = LoadingComponent
      ? React.createElement(LoadingComponent, createDynamicLoadingProps({ retry }))
      : null;
    const lazyElement = createElementWithProps(LazyComponent, props);
    let content: React.ReactNode = lazyElement;
    if (LoadingComponent && !isAppRouterTree) {
      const ErrorBoundary = getDynamicErrorBoundary();
      if (ErrorBoundary) {
        content = React.createElement(
          ErrorBoundary,
          { fallback: LoadingComponent, retry, resetKey: retryKey },
          lazyElement,
        );
      }
    }
    return createDynamicBoundary(
      fallback,
      content,
      preloadModuleIds,
      preloadCss,
      preloadSharedCss,
      LoadingComponent != null || !isAppRouterTree,
    );
  };

  ClientDynamic.displayName = "DynamicClient";
  return ClientDynamic;
}

export function noSSR<P = {}>(
  LoadableInitializer: LoadableFn<P>,
  loadableOptions: DynamicOptions<P>,
): React.ComponentType<P> {
  // Match Next's legacy helper: prevent react-loadable metadata from
  // preloading, and never invoke the initializer during server rendering.
  delete loadableOptions.webpack;
  delete loadableOptions.modules;

  if (!isServer) {
    return LoadableInitializer(loadableOptions);
  }

  const Loading = loadableOptions.loading!;
  const NoSSR = () =>
    React.createElement(Loading, {
      error: null,
      isLoading: true,
      pastDelay: false,
      timedOut: false,
    });
  NoSSR.displayName = "NoSSR";
  return NoSSR;
}

// `next/dynamic` is CommonJS in Next.js with `__esModule` set
// (packages/next/dist/shared/lib/dynamic.js), so a CommonJS dependency's
// `__importDefault(require("next/dynamic")).default` is `dynamic`.
export const __esModule = true;

export default dynamic;
