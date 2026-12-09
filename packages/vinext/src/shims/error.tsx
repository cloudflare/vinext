/**
 * next/error shim
 *
 * Provides the default Next.js error page component.
 * Used by apps that import `import Error from 'next/error'` for
 * custom error handling in getServerSideProps or API routes.
 *
 * Also exports the App Router error-boundary HOC (`catchError`, plus its
 * former unstable name) and its `ErrorInfo` type, mirroring `next/error`'s
 * public surface.
 */
import React from "react";
import type { catchError as NextCatchError, ErrorInfo } from "@vinext/types/next/vinext/error";
import type { IncomingMessage, ServerResponse } from "node:http";
import Head from "./head.js";
import { isNextRouterError } from "./navigation.js";
import { useUntrackedPathname } from "./internal/navigation-untracked.js";
import { trackSegmentFallback } from "./internal/shown-segment-fallbacks.js";
import { AppRouterContext, type AppRouterInstance } from "./internal/app-router-context.js";
import { RouterContext } from "./internal/router-context.js";

const statusCodes: Record<number, string> = {
  400: "Bad Request",
  404: "This page could not be found",
  405: "Method Not Allowed",
  500: "Internal Server Error",
};

export type ErrorProps = {
  statusCode: number;
  hostname?: string;
  title?: string;
  withDarkMode?: boolean;
};

type ErrorPageContext = {
  err?: (Error & { statusCode?: number }) | null;
  req?: IncomingMessage;
  res?: ServerResponse;
};

function getErrorInitialProps({ err, req, res }: ErrorPageContext): ErrorProps {
  const statusCode = res?.statusCode ? res.statusCode : err ? err.statusCode! : 404;
  let hostname: string | undefined;

  if (typeof window !== "undefined") {
    hostname = window.location.hostname;
  } else if (req) {
    if (req.url) {
      try {
        hostname = new URL(req.url).hostname;
      } catch {
        // Node Pages requests commonly expose a path-only URL, so use the
        // request Host header below when no absolute request URL is available.
      }
    }

    if (!hostname) {
      const host = Array.isArray(req.headers?.host) ? req.headers.host[0] : req.headers?.host;
      if (host) hostname = new URL(`http://${host}`).hostname;
    }
  }

  return { statusCode, hostname };
}

const styles: Record<string, React.CSSProperties> = {
  error: {
    fontFamily:
      'system-ui,"Segoe UI",Roboto,Helvetica,Arial,sans-serif,"Apple Color Emoji","Segoe UI Emoji"',
    height: "100vh",
    textAlign: "center",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
  },
  desc: { lineHeight: "48px" },
  h1: {
    display: "inline-block",
    margin: "0 20px 0 0",
    paddingRight: 23,
    fontSize: 24,
    fontWeight: 500,
    verticalAlign: "top",
  },
  h2: { fontSize: 14, fontWeight: 400, lineHeight: "28px" },
  wrap: { display: "inline-block" },
};

class ErrorComponent<P = {}> extends React.Component<P & ErrorProps> {
  static displayName = "ErrorPage";
  static getInitialProps = getErrorInitialProps;
  static origGetInitialProps = getErrorInitialProps;

  render(): React.ReactElement {
    const { statusCode, hostname, title: customTitle, withDarkMode = true } = this.props;
    const title = customTitle || statusCodes[statusCode] || "An unexpected error has occurred";

    return React.createElement(
      "div",
      { style: styles.error },
      React.createElement(
        Head,
        null,
        React.createElement(
          "title",
          null,
          statusCode
            ? `${statusCode}: ${title}`
            : "Application error: a client-side exception has occurred",
        ),
      ),
      React.createElement(
        "div",
        { style: styles.desc },
        React.createElement("style", {
          dangerouslySetInnerHTML: {
            __html: `body{color:#000;background:#fff;margin:0}.next-error-h1{border-right:1px solid rgba(0,0,0,.3)}${
              withDarkMode
                ? "@media (prefers-color-scheme:dark){body{color:#fff;background:#000}.next-error-h1{border-right:1px solid rgba(255,255,255,.3)}}"
                : ""
            }`,
          },
        }),
        statusCode
          ? React.createElement("h1", { className: "next-error-h1", style: styles.h1 }, statusCode)
          : null,
        React.createElement(
          "div",
          { style: styles.wrap },
          React.createElement(
            "h2",
            { style: styles.h2 },
            customTitle || statusCode
              ? `${title}.`
              : `Application error: a client-side exception has occurred${hostname ? ` while loading ${hostname}` : ""} (see the browser console for more information).`,
          ),
        ),
      ),
    );
  }
}

export default ErrorComponent;

// ---------------------------------------------------------------------------
// catchError — App Router error-boundary HOC
//
// `catchError(fallback)` returns a Component that renders `children`
// and, if the children throw, renders the user-supplied fallback with an
// `ErrorInfo` object. Internal Next.js navigation signals (redirect /
// notFound / forbidden / unauthorized) are rethrown so they reach the outer
// framework boundaries.
//
// Ported from Next.js:
//   https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/catch-error.tsx
//   https://github.com/vercel/next.js/blob/canary/packages/next/src/api/error.ts
//   https://github.com/vercel/next.js/blob/canary/packages/next/src/api/error.react-server.ts
//
// Differences from Next.js:
//   - Bot-user-agent graceful-degradation, `handleHardNavError`, and
//     `handleISRError` are not yet supported. Errors always render the
//     fallback in non-bot contexts.
//   - The react-server entry exports a client-only diagnostic stub.
// ---------------------------------------------------------------------------

export type { ErrorInfo } from "@vinext/types/next/vinext/error";

type LegacyErrorInfo = ErrorInfo & { unstable_retry: () => void };
// oxlint-disable-next-line typescript/no-explicit-any -- Match Next.js's public generic constraint exactly.
type _UserProps = Record<string, any>;

type _CatchErrorState = { thrownValue: unknown } | null;
type _CatchErrorProps<P extends _UserProps> = {
  children?: React.ReactNode;
  fallback: React.ComponentType<{
    props: P;
    errorInfo: LegacyErrorInfo;
  }>;
  isPagesRouter: boolean;
  pathname: string | null;
  props: P;
};

type _CatchErrorInternalState = {
  error: _CatchErrorState;
  previousPathname: string | null;
};

const _CatchErrorAppRouterContext =
  AppRouterContext ?? React.createContext<AppRouterInstance | null>(null);

class _CatchError<P extends _UserProps> extends React.Component<
  _CatchErrorProps<P>,
  _CatchErrorInternalState
> {
  static contextType = _CatchErrorAppRouterContext;
  declare context: AppRouterInstance | null;

  // Match Next.js's DevTools label so userland tooling/snapshots align.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/catch-error.tsx
  static displayName = "catchError(Next.CatchError)";

  constructor(props: _CatchErrorProps<P>) {
    super(props);
    this.state = {
      error: null,
      previousPathname: props.pathname,
    };
  }

  static getDerivedStateFromError(thrownValue: unknown): { error: _CatchErrorState } {
    if (isNextRouterError(thrownValue)) {
      // Re-throw redirect/notFound/etc. so an outer framework boundary handles
      // them. Matches Next.js's CatchError.getDerivedStateFromError().
      throw thrownValue;
    }
    return { error: { thrownValue } };
  }

  static getDerivedStateFromProps(
    props: Pick<_CatchErrorProps<_UserProps>, "pathname">,
    state: _CatchErrorInternalState,
  ): _CatchErrorInternalState {
    if (props.pathname !== state.previousPathname && state.error) {
      return {
        error: null,
        previousPathname: props.pathname,
      };
    }
    return {
      error: state.error,
      previousPathname: props.pathname,
    };
  }

  componentDidMount(): void {
    trackSegmentFallback(this, this.state.error !== null);
  }

  componentDidUpdate(): void {
    trackSegmentFallback(this, this.state.error !== null);
  }

  componentWillUnmount(): void {
    trackSegmentFallback(this, false);
  }

  reset = (): void => {
    this.setState({ error: null });
  };

  retry = (): void => {
    if (this.props.isPagesRouter) {
      throw new Error(
        "`retry()` can only be used in the App Router. Use `reset()` in the Pages Router.",
      );
    }
    // Matches Next.js's App Router branch in
    // packages/next/src/client/components/catch-error.tsx — refresh the
    // current route, then clear the error so children re-render. Wrapped in
    // startTransition so the in-flight refresh and the reset commit
    // together (no flash of the children rendering with stale data).
    React.startTransition(() => {
      this.context?.refresh();
      this.reset();
    });
  };

  // Retain the pre-16.3 API and its diagnostic for existing applications.
  unstable_retry = (): void => {
    if (this.props.isPagesRouter) {
      throw new Error(
        "`unstable_retry()` can only be used in the App Router. Use `reset()` in the Pages Router.",
      );
    }
    this.retry();
  };

  render(): React.ReactNode {
    if (this.state.error) {
      const Fallback = this.props.fallback;
      const errorInfo: LegacyErrorInfo = {
        error: this.state.error.thrownValue,
        reset: this.reset,
        retry: this.retry,
        unstable_retry: this.unstable_retry,
      };
      return React.createElement(Fallback, { props: this.props.props, errorInfo });
    }
    return this.props.children;
  }
}

/**
 * Wrap a fallback render function in a Component-level error boundary.
 * Returns a Component that renders `children` and, on error, renders the
 * supplied fallback with an `ErrorInfo` value.
 *
 * Ported from Next.js:
 *   https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/catch-error.tsx
 */
function createCatchError<P extends _UserProps>(
  fallback: (props: P, errorInfo: LegacyErrorInfo) => React.ReactNode,
): React.ComponentType<P & { children?: React.ReactNode }> {
  const Fallback = ({
    props,
    errorInfo,
  }: {
    props: P;
    errorInfo: LegacyErrorInfo;
  }): React.ReactNode => fallback(props, errorInfo);

  Fallback.displayName = fallback.name || "CatchErrorFallback";

  function CatchErrorBoundary(allProps: P & { children?: React.ReactNode }): React.ReactElement {
    const { children, ...rest } = allProps;
    const pathname = useUntrackedPathname();
    const isPagesRouter = React.useContext(RouterContext) !== null;
    // Boundary assertion: React's prop rest type is `Omit<P & { children?: ... }, "children">`;
    // by construction `children` is the only key removed, so the remaining
    // object is the user prop bag P that Next passes to the fallback.
    const forwardedProps = rest as P;
    return React.createElement(
      _CatchError<P>,
      {
        fallback: Fallback,
        isPagesRouter,
        pathname,
        props: forwardedProps,
      },
      children as React.ReactNode,
    );
  }
  CatchErrorBoundary.displayName = `catchError(${fallback.name || "CatchErrorFallback"})`;
  return CatchErrorBoundary;
}

// Next.js stabilized this API in 16.3. Keep the unstable name for existing
// vinext applications while exposing the current public name. Next.js 16.4.6
// no longer declares the unstable name, so it takes the stable one's type.
export const catchError: typeof NextCatchError = createCatchError;
export const unstable_catchError: typeof NextCatchError = createCatchError;
