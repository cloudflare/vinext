"use client";

import React from "react";
import { decodeRedirectError, isRedirectError } from "./navigation-server.js";
import {
  isRedirectToCurrentUrl,
  useErrorBoundaryPathname,
  useErrorBoundaryRouter,
} from "./error-boundary-navigation.js";
import DefaultGlobalError from "./default-global-error.js";
import { useAppRouterCommitId } from "./app-router-scroll.js";
import { handleAppNavigationFailure } from "../client/app-nav-failure-handler.js";
import { VINEXT_DEV_ERROR_RECOVERY_EVENT } from "../utils/dev-error-recovery-event.js";
import { isNavigationSignalError } from "../utils/navigation-signal.js";
import { forbidden, notFound, unauthorized } from "./navigation-errors.js";
import {
  consumeCaughtNotFoundBoundary,
  useCaughtNotFoundBoundary,
} from "./caught-not-found-boundaries.js";

export type ErrorBoundaryProps = {
  fallback: React.ComponentType<{ error: unknown; reset: () => void }>;
  children: React.ReactNode;
  /** Whether this boundary renders global-error, at the root of the page. */
  isGlobalErrorBoundary?: boolean;
  resetKey?: string | null;
};

export type SerializedBoundaryError = {
  digest?: string;
  message: string;
  name?: string;
  stack?: string;
};

export function SerializedErrorBoundary({
  fallback: Fallback,
  error,
}: {
  fallback: React.ComponentType<{ error: Error & { digest?: string }; reset: () => void }>;
  error: SerializedBoundaryError;
}) {
  const reconstructedError = Object.assign(new Error(error.message), {
    digest: error.digest,
    name: error.name ?? "Error",
    stack: error.stack,
  });
  return <Fallback error={reconstructedError} reset={() => globalThis.location?.reload()} />;
}

type CapturedError = {
  thrownValue: unknown;
};

type RedirectBoundaryState = {
  redirect: string | null;
  redirectType: "push" | "replace" | null;
  /** The thrown redirect error, so a re-throw of one already followed is recognised. */
  redirectError: unknown;
  previousResetKey: string | null;
  previousCommitId: number | null;
};

type FollowedRedirect = {
  commitId: number | null;
  error: unknown;
  redirect: string;
  redirectType: "push" | "replace";
};

type RedirectBoundaryProps = {
  children?: React.ReactNode;
  /** The committed route tree's id, which changes each time a navigation commits. */
  commitId?: number | null;
  resetKey?: string | null;
};

type ErrorBoundaryInnerProps = {
  isImplicitRootErrorBoundary?: boolean;
  pathname: string | null;
  wrapsGlobalErrorBoundary?: boolean;
} & ErrorBoundaryProps;

export type ErrorBoundaryState = {
  error: CapturedError | null;
  previousPathname: string | null;
  previousResetKey: string | null;
};

type BoundaryResetProps = {
  pathname: string | null;
  resetKey?: string | null;
};

type BoundaryResetState = {
  previousPathname: string | null;
  previousResetKey: string | null;
};

function normalizeBoundaryResetKey(resetKey: string | null | undefined): string | null {
  return resetKey === undefined || resetKey === null || resetKey === "" ? null : resetKey;
}

function readBoundaryResetState(props: BoundaryResetProps): BoundaryResetState {
  return {
    previousPathname: props.pathname,
    previousResetKey: normalizeBoundaryResetKey(props.resetKey),
  };
}

// Next.js's ErrorBoundary and HTTPAccessFallbackErrorBoundary clear on any
// visible pathname change, and its LayoutRouter remounts them when the segment
// below them changes. The reset key stands in for that remount, so either
// change clears them.
// https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/error-boundary.tsx
// https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/http-access-fallback/error-boundary.tsx
function shouldResetSegmentBoundary(
  nextResetState: BoundaryResetState,
  previousResetState: BoundaryResetState,
): boolean {
  return (
    nextResetState.previousPathname !== previousResetState.previousPathname ||
    normalizeBoundaryResetKey(nextResetState.previousResetKey) !==
      normalizeBoundaryResetKey(previousResetState.previousResetKey)
  );
}

function addDevErrorRecoveryListener(listener: () => void): void {
  if (typeof window === "undefined") return;
  window.addEventListener(VINEXT_DEV_ERROR_RECOVERY_EVENT, listener);
}

function removeDevErrorRecoveryListener(listener: () => void): void {
  if (typeof window === "undefined") return;
  window.removeEventListener(VINEXT_DEV_ERROR_RECOVERY_EVENT, listener);
}

function HandleRedirect({
  redirect,
  redirectType,
  reset,
  stopsSelfRedirect,
}: {
  redirect: string;
  redirectType: "push" | "replace";
  reset: () => void;
  stopsSelfRedirect: boolean;
}) {
  const router = useErrorBoundaryRouter();

  React.useEffect(() => {
    if (stopsSelfRedirect && isRedirectToCurrentUrl(redirect)) {
      // Following it would refetch the same page forever, as Next.js does.
      console.error(
        "[vinext] redirect() resolved to the current URL — not following it, to prevent an infinite loop.",
      );
      return;
    }
    React.startTransition(() => {
      if (redirectType === "push") {
        router.push(redirect);
      } else {
        router.replace(redirect);
      }
      reset();
    });
  }, [redirect, redirectType, reset, router, stopsSelfRedirect]);

  return null;
}

export class RedirectErrorBoundary extends React.Component<
  RedirectBoundaryProps,
  RedirectBoundaryState
> {
  /**
   * The redirect this boundary last followed, and the committed tree it was
   * followed from.
   *
   * HandleRedirect resets the boundary in the same transition as the redirect
   * navigation. When a newer navigation supersedes that one, the transition
   * still renders: the boundary resets while the redirecting tree is mounted,
   * and that tree throws the same redirect again. Following it a second time
   * would start the redirect navigation after the newer one, and cancel it.
   * So a redirect is followed at most once per committed tree.
   */
  private followedRedirect: FollowedRedirect | null = null;

  constructor(props: RedirectBoundaryProps) {
    super(props);
    this.state = {
      redirect: null,
      redirectType: null,
      redirectError: null,
      previousResetKey: normalizeBoundaryResetKey(props.resetKey),
      previousCommitId: props.commitId ?? null,
    };
  }

  // A redirect the router refuses (a javascript: URL) is never reset by
  // HandleRedirect. Next.js mounts a boundary per segment, so navigating to
  // another segment starts clean; the reset key gives this shared boundary the
  // same behavior. A newly committed tree renders the children again too: a
  // layout the client keeps across a navigation keeps its reset key and
  // children, and a boundary showing a redirect it already followed must not
  // stay empty under the new page.
  static getDerivedStateFromProps(
    props: RedirectBoundaryProps,
    state: RedirectBoundaryState,
  ): Partial<RedirectBoundaryState> | null {
    const resetKey = normalizeBoundaryResetKey(props.resetKey);
    const commitId = props.commitId ?? null;
    if (resetKey === state.previousResetKey && commitId === state.previousCommitId) return null;
    if (resetKey === state.previousResetKey && state.redirect === null) {
      return { previousCommitId: commitId };
    }
    return {
      redirect: null,
      redirectType: null,
      redirectError: null,
      previousResetKey: resetKey,
      previousCommitId: commitId,
    };
  }

  static getDerivedStateFromError(
    error: unknown,
  ): Pick<RedirectBoundaryState, "redirect" | "redirectType" | "redirectError"> {
    if (isRedirectError(error)) {
      // Next.js parity: an outer RedirectBoundary that has already started
      // handling a redirect marks the error as `handled` so that, if React
      // re-throws the same error during a retry render, an inner boundary
      // doesn't re-dispatch the same `router.replace()`. Vinext doesn't
      // currently emit `handled` itself (we never assign it on the error
      // object), but we keep the branch so behavior matches Next.js if a
      // host or future change ever does.
      if ("handled" in error && error.handled) {
        return {
          redirect: null,
          redirectType: null,
          redirectError: null,
        };
      }

      const result = decodeRedirectError(error.digest);
      if (!result) {
        // Re-throw malformed digests so the error reaches a regular error
        // boundary instead of being silently swallowed.
        throw error;
      }

      return {
        redirect: result.url,
        redirectType: result.type,
        redirectError: error,
      };
    }

    throw error;
  }

  /** Called by HandleRedirect once it has dispatched the redirect navigation. */
  private readonly resetAfterFollowing = (): void => {
    const { redirect, redirectType, redirectError } = this.state;
    if (redirect !== null && redirectType !== null) {
      this.followedRedirect = {
        commitId: this.props.commitId ?? null,
        error: redirectError,
        redirect,
        redirectType,
      };
    }
    this.setState({ redirect: null, redirectType: null, redirectError: null });
  };

  /**
   * Whether the caught redirect is one this boundary already followed, thrown
   * again before another tree has committed. A server redirect is the same
   * error object each time its RSC payload renders; a redirect() from a client
   * component is a new one each render, so it is matched by its target.
   */
  private isAlreadyFollowed(redirect: string, redirectType: "push" | "replace"): boolean {
    const followed = this.followedRedirect;
    if (followed === null || followed.commitId !== (this.props.commitId ?? null)) return false;
    if (followed.error !== null && followed.error === this.state.redirectError) return true;
    return followed.redirect === redirect && followed.redirectType === redirectType;
  }

  render() {
    const { redirect, redirectType } = this.state;
    if (redirect !== null && redirectType !== null) {
      // The navigation it started, or a newer one, decides what renders next.
      if (this.isAlreadyFollowed(redirect, redirectType)) return null;
      return (
        <HandleRedirect
          redirect={redirect}
          redirectType={redirectType}
          reset={this.resetAfterFollowing}
          // Page and slot boundaries (the ones with a reset key) render inside
          // the committed route, so the browser URL is already the redirecting
          // page's. The root boundary can catch a redirect before that commit.
          stopsSelfRedirect={this.props.resetKey !== undefined}
        />
      );
    }

    return this.props.children;
  }
}

export function RedirectBoundary({ children, resetKey }: RedirectBoundaryProps) {
  const commitId = useAppRouterCommitId();
  return (
    <RedirectErrorBoundary commitId={commitId} resetKey={resetKey}>
      {children}
    </RedirectErrorBoundary>
  );
}

/**
 * Generic ErrorBoundary used to wrap route segments with error.tsx.
 * This must be a client component since error boundaries use
 * componentDidCatch / getDerivedStateFromError.
 */
export class ErrorBoundaryInner extends React.Component<
  ErrorBoundaryInnerProps,
  ErrorBoundaryState
> {
  constructor(props: ErrorBoundaryInnerProps) {
    super(props);
    this.state = {
      error: null,
      ...readBoundaryResetState(props),
    };
  }

  static getDerivedStateFromProps(
    props: ErrorBoundaryInnerProps,
    state: ErrorBoundaryState,
  ): ErrorBoundaryState | null {
    const nextResetState = readBoundaryResetState(props);
    if (state.error && handleAppNavigationFailure(state.error.thrownValue)) {
      return { error: null, ...nextResetState };
    }
    if (state.error && shouldResetSegmentBoundary(nextResetState, state)) {
      return { error: null, ...nextResetState };
    }
    return {
      error: state.error,
      ...nextResetState,
    };
  }

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    // notFound(), forbidden(), unauthorized(), and redirect() must propagate
    // past error boundaries. Re-throw them so they bubble up to the
    // framework's HTTP access fallback / redirect handler.
    if (isNavigationSignalError(error)) {
      throw error;
    }
    return { error: { thrownValue: error } };
  }

  handleDevErrorRecovery = () => {
    if (!this.state.error) return;
    this.setState({
      error: null,
      ...readBoundaryResetState(this.props),
    });
  };

  componentDidMount(): void {
    addDevErrorRecoveryListener(this.handleDevErrorRecovery);
  }

  componentWillUnmount(): void {
    removeDevErrorRecoveryListener(this.handleDevErrorRecovery);
  }

  reset = () => {
    this.setState({ error: null });
  };

  render() {
    if (this.state.error) {
      const FallbackComponent = this.props.fallback;
      return <FallbackComponent error={this.state.error.thrownValue} reset={this.reset} />;
    }
    return this.props.children;
  }
}

export function ErrorBoundary({
  fallback,
  children,
  isGlobalErrorBoundary,
  resetKey,
}: ErrorBoundaryProps) {
  const pathname = useErrorBoundaryPathname();
  return (
    <ErrorBoundaryInner
      pathname={pathname}
      resetKey={resetKey}
      fallback={fallback}
      isGlobalErrorBoundary={isGlobalErrorBoundary}
    >
      {children}
    </ErrorBoundaryInner>
  );
}

// ---------------------------------------------------------------------------
// GlobalErrorBoundary — outermost root error boundary whose fallback is the
// built-in default global-error component. It guards the user's
// `app/global-error.tsx`: if that boundary itself throws while rendering,
// React unwinds to this outer boundary and renders the minimal built-in
// fallback UI instead of crashing the whole request.
//
// Mirrors Next.js, which nests the user's global-error inside an outer
// `RootErrorBoundary errorComponent={DefaultGlobalError}`:
// https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/app-router.tsx
// ---------------------------------------------------------------------------

export function GlobalErrorBoundary({
  fallback,
  children,
  wrapsGlobalErrorBoundary,
}: {
  fallback: React.ComponentType<{ error: unknown; reset: () => void }>;
  children: React.ReactNode;
  // Set when the children are the user's global-error boundary, so a catch
  // here means that boundary's fallback threw.
  wrapsGlobalErrorBoundary?: boolean;
}) {
  const pathname = useErrorBoundaryPathname();
  // No `resetKey`: as the outermost root boundary it resets only on pathname
  // change (the ErrorBoundaryInner default), matching Next.js's RootErrorBoundary
  // which also has no per-segment reset key.
  return (
    <ErrorBoundaryInner
      pathname={pathname}
      fallback={fallback}
      isImplicitRootErrorBoundary={fallback === DefaultGlobalError}
      wrapsGlobalErrorBoundary={wrapsGlobalErrorBoundary}
    >
      {children}
    </ErrorBoundaryInner>
  );
}

// ---------------------------------------------------------------------------
// NotFoundBoundary — catches notFound() on the client and renders not-found.tsx
// ---------------------------------------------------------------------------

type NotFoundBoundaryProps = {
  fallback: React.ReactNode;
  children: React.ReactNode;
  resetKey?: string | null;
  /** A parallel slot boundary's or the page catcher's id, which the document may render caught. */
  caughtId?: string;
};

type NotFoundBoundaryInnerProps = {
  pathname: string | null;
  initiallyNotFound?: boolean;
} & NotFoundBoundaryProps;

type NotFoundBoundaryState = {
  notFound: boolean;
  previousPathname: string | null;
  previousResetKey: string | null;
};

/**
 * Inner class component that catches notFound() errors and renders the
 * not-found.tsx fallback. Resets when the pathname or the caller's segment
 * reset key changes.
 *
 * The ErrorBoundary above re-throws notFound errors so they propagate up to this
 * boundary. This must be placed above the ErrorBoundary in the component tree.
 */
export class NotFoundBoundaryInner extends React.Component<
  NotFoundBoundaryInnerProps,
  NotFoundBoundaryState
> {
  constructor(props: NotFoundBoundaryInnerProps) {
    super(props);
    this.state = { notFound: props.initiallyNotFound === true, ...readBoundaryResetState(props) };
  }

  componentDidMount(): void {
    if (this.props.initiallyNotFound === true) consumeCaughtNotFoundBoundary(this.props.caughtId);
  }

  static getDerivedStateFromProps(
    props: NotFoundBoundaryInnerProps,
    state: NotFoundBoundaryState,
  ): NotFoundBoundaryState | null {
    const nextResetState = readBoundaryResetState(props);
    if (state.notFound && shouldResetSegmentBoundary(nextResetState, state)) {
      return { notFound: false, ...nextResetState };
    }
    return { notFound: state.notFound, ...nextResetState };
  }

  static getDerivedStateFromError(error: unknown): Partial<NotFoundBoundaryState> {
    if (error && typeof error === "object" && "digest" in error) {
      const digest = String(error.digest);
      if (digest === "NEXT_NOT_FOUND" || digest === "NEXT_HTTP_ERROR_FALLBACK;404") {
        return { notFound: true };
      }
    }
    // Not a notFound error — re-throw so it reaches an ErrorBoundary or propagates
    throw error;
  }

  render() {
    if (this.state.notFound) {
      return (
        <>
          <meta name="robots" content="noindex" />
          {this.props.fallback}
        </>
      );
    }
    return this.props.children;
  }
}

/**
 * Fallback for a page-level access boundary whose file belongs to an ancestor
 * layout. Rethrowing from the fallback hands the signal to the next boundary
 * up, so that layout's copy renders in place of the layouts below it while the
 * page-level boundary keeps the element shape sibling routes share.
 */
export function HttpAccessFallbackPassthrough({ status }: { status: 401 | 403 | 404 }): never {
  if (status === 403) forbidden();
  if (status === 401) unauthorized();
  notFound();
}

/**
 * Wrapper that reads the current pathname and passes it to the inner class
 * component.
 */
export function NotFoundBoundary({
  fallback,
  children,
  resetKey,
  caughtId,
}: NotFoundBoundaryProps) {
  const pathname = useErrorBoundaryPathname();
  const initiallyNotFound = useCaughtNotFoundBoundary(caughtId);
  return (
    <NotFoundBoundaryInner
      pathname={pathname}
      resetKey={resetKey}
      fallback={fallback}
      caughtId={caughtId}
      initiallyNotFound={initiallyNotFound}
    >
      {children}
    </NotFoundBoundaryInner>
  );
}

// ---------------------------------------------------------------------------
// ForbiddenBoundary — catches forbidden() on the client and renders forbidden.tsx
// ---------------------------------------------------------------------------

type ForbiddenBoundaryProps = {
  fallback: React.ReactNode;
  children: React.ReactNode;
  resetKey?: string | null;
  /** The page catcher's id, which the document may render caught. */
  caughtId?: string;
};

type ForbiddenBoundaryInnerProps = {
  pathname: string | null;
  initiallyForbidden?: boolean;
} & ForbiddenBoundaryProps;

type ForbiddenBoundaryState = {
  forbidden: boolean;
  previousPathname: string | null;
  previousResetKey: string | null;
};

export class ForbiddenBoundaryInner extends React.Component<
  ForbiddenBoundaryInnerProps,
  ForbiddenBoundaryState
> {
  constructor(props: ForbiddenBoundaryInnerProps) {
    super(props);
    this.state = {
      forbidden: props.initiallyForbidden === true,
      ...readBoundaryResetState(props),
    };
  }

  componentDidMount(): void {
    if (this.props.initiallyForbidden === true) consumeCaughtNotFoundBoundary(this.props.caughtId);
  }

  static getDerivedStateFromProps(
    props: ForbiddenBoundaryInnerProps,
    state: ForbiddenBoundaryState,
  ): ForbiddenBoundaryState | null {
    const nextResetState = readBoundaryResetState(props);
    if (state.forbidden && shouldResetSegmentBoundary(nextResetState, state)) {
      return { forbidden: false, ...nextResetState };
    }
    return { forbidden: state.forbidden, ...nextResetState };
  }

  static getDerivedStateFromError(error: unknown): Partial<ForbiddenBoundaryState> {
    if (error && typeof error === "object" && "digest" in error) {
      const digest = String(error.digest);
      if (digest === "NEXT_HTTP_ERROR_FALLBACK;403") {
        return { forbidden: true };
      }
    }
    throw error;
  }

  render() {
    if (this.state.forbidden) {
      return (
        <>
          <meta name="robots" content="noindex" />
          {this.props.fallback}
        </>
      );
    }
    return this.props.children;
  }
}

export function ForbiddenBoundary({
  fallback,
  children,
  resetKey,
  caughtId,
}: ForbiddenBoundaryProps) {
  const pathname = useErrorBoundaryPathname();
  const initiallyForbidden = useCaughtNotFoundBoundary(caughtId);
  return (
    <ForbiddenBoundaryInner
      pathname={pathname}
      resetKey={resetKey}
      fallback={fallback}
      caughtId={caughtId}
      initiallyForbidden={initiallyForbidden}
    >
      {children}
    </ForbiddenBoundaryInner>
  );
}

// ---------------------------------------------------------------------------
// UnauthorizedBoundary — catches unauthorized() on the client and renders unauthorized.tsx
// ---------------------------------------------------------------------------

type UnauthorizedBoundaryProps = {
  fallback: React.ReactNode;
  children: React.ReactNode;
  resetKey?: string | null;
  /** The page catcher's id, which the document may render caught. */
  caughtId?: string;
};

type UnauthorizedBoundaryInnerProps = {
  pathname: string | null;
  initiallyUnauthorized?: boolean;
} & UnauthorizedBoundaryProps;

type UnauthorizedBoundaryState = {
  unauthorized: boolean;
  previousPathname: string | null;
  previousResetKey: string | null;
};

export class UnauthorizedBoundaryInner extends React.Component<
  UnauthorizedBoundaryInnerProps,
  UnauthorizedBoundaryState
> {
  constructor(props: UnauthorizedBoundaryInnerProps) {
    super(props);
    this.state = {
      unauthorized: props.initiallyUnauthorized === true,
      ...readBoundaryResetState(props),
    };
  }

  componentDidMount(): void {
    if (this.props.initiallyUnauthorized === true)
      consumeCaughtNotFoundBoundary(this.props.caughtId);
  }

  static getDerivedStateFromProps(
    props: UnauthorizedBoundaryInnerProps,
    state: UnauthorizedBoundaryState,
  ): UnauthorizedBoundaryState | null {
    const nextResetState = readBoundaryResetState(props);
    if (state.unauthorized && shouldResetSegmentBoundary(nextResetState, state)) {
      return { unauthorized: false, ...nextResetState };
    }
    return { unauthorized: state.unauthorized, ...nextResetState };
  }

  static getDerivedStateFromError(error: unknown): Partial<UnauthorizedBoundaryState> {
    if (error && typeof error === "object" && "digest" in error) {
      const digest = String(error.digest);
      if (digest === "NEXT_HTTP_ERROR_FALLBACK;401") {
        return { unauthorized: true };
      }
    }
    throw error;
  }

  render() {
    if (this.state.unauthorized) {
      return (
        <>
          <meta name="robots" content="noindex" />
          {this.props.fallback}
        </>
      );
    }
    return this.props.children;
  }
}

export function UnauthorizedBoundary({
  fallback,
  children,
  resetKey,
  caughtId,
}: UnauthorizedBoundaryProps) {
  const pathname = useErrorBoundaryPathname();
  const initiallyUnauthorized = useCaughtNotFoundBoundary(caughtId);
  return (
    <UnauthorizedBoundaryInner
      pathname={pathname}
      resetKey={resetKey}
      fallback={fallback}
      caughtId={caughtId}
      initiallyUnauthorized={initiallyUnauthorized}
    >
      {children}
    </UnauthorizedBoundaryInner>
  );
}

// ---------------------------------------------------------------------------
// DevRecoveryBoundary — dev-only top-level boundary inside BrowserRoot.
// Catches any render error that isn't already handled by a user-defined
// error.tsx (or the access-fallback boundaries above), renders nothing, and
// keeps BrowserRoot mounted so HMR can dispatch a new RSC payload without a
// full page reload. Resets on resetKey change — the caller bumps that key
// (e.g. via treeState.renderId) when a fresh tree is dispatched.
//
// Routing sentinels are re-thrown so notFound()/redirect()/forbidden()/
// unauthorized() still reach their dedicated boundaries above.
// ---------------------------------------------------------------------------

export type DevRecoveryBoundaryProps = {
  isImplicitRootErrorBoundary?: boolean;
  resetKey: number;
  // Called from componentDidCatch with the current resetKey so the host can
  // run any pending side effects that NavigationCommitSignal would normally
  // drive on commit — most importantly the URL update for the in-flight
  // soft-nav. Without this, a navigation that fails mid-render leaves the
  // browser on the previous URL even though the boundary recovered.
  //
  // The error itself is intentionally not passed: React's onCaughtError option
  // already routes the error to the dev overlay, so this callback is only for
  // commit-side effects keyed by resetKey.
  onCatch?: (resetKey: number) => void;
  // Children come through React.Component's PropsWithChildren default; declared
  // optional so callers can pass them positionally to createElement without
  // tripping the eslint no-children-prop rule.
  children?: React.ReactNode;
};

type DevRecoveryBoundaryState = {
  error: CapturedError | null;
  previousResetKey: number;
};

export class DevRecoveryBoundary extends React.Component<
  DevRecoveryBoundaryProps,
  DevRecoveryBoundaryState
> {
  constructor(props: DevRecoveryBoundaryProps) {
    super(props);
    this.state = { error: null, previousResetKey: props.resetKey };
  }

  static getDerivedStateFromProps(
    props: DevRecoveryBoundaryProps,
    state: DevRecoveryBoundaryState,
  ): DevRecoveryBoundaryState | null {
    if (props.resetKey === state.previousResetKey) {
      return null;
    }
    return { error: null, previousResetKey: props.resetKey };
  }

  static getDerivedStateFromError(error: unknown): Partial<DevRecoveryBoundaryState> {
    // Re-throw routing sentinels so they still reach NotFoundBoundary /
    // RedirectBoundary / Forbidden / Unauthorized above.
    if (isNavigationSignalError(error)) {
      throw error;
    }
    return { error: { thrownValue: error } };
  }

  handleDevErrorRecovery = () => {
    if (!this.state.error) return;
    this.setState({
      error: null,
      previousResetKey: this.props.resetKey,
    });
  };

  componentDidMount(): void {
    addDevErrorRecoveryListener(this.handleDevErrorRecovery);
  }

  componentWillUnmount(): void {
    removeDevErrorRecoveryListener(this.handleDevErrorRecovery);
  }

  componentDidCatch(): void {
    this.props.onCatch?.(this.props.resetKey);
  }

  render() {
    if (this.state.error) {
      // Render nothing — the dev overlay (mounted in a separate React root)
      // shows the actual error to the developer. HMR pushing a new payload
      // bumps resetKey above, clearing this state and letting the children
      // re-render with the fixed code.
      return null;
    }
    return this.props.children;
  }
}
