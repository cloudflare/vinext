// Keep the RSC surface independent from the browser navigation runtime.
//
// Like Next.js's navigation.react-server, this omits the client-only hooks
// (useRouter, usePathname, useSearchParams, useParams,
// useSelectedLayoutSegment(s), useServerInsertedHTML). A Server Component that
// calls one gets the actionable "only works in Client Components" message from
// rewriteClientHookError.
export {
  // Types
  type NavigationContext,
  type SegmentMap,

  // Server-side navigation state
  GLOBAL_ACCESSORS_KEY,
  _registerStateAccessors,
  getNavigationContext,
  setNavigationContext,

  // Layout segment context (returns null in RSC — createContext unavailable)
  getLayoutSegmentContext,
  ServerInsertedHTMLContext,

  // Server-inserted HTML
  flushServerInsertedHTML,
  renderServerInsertedHTML,
  clearServerInsertedHTML,

  // Control-flow errors
  HTTP_ERROR_FALLBACK_ERROR_CODE,
  isHTTPAccessFallbackError,
  getAccessFallbackHTTPStatus,
  RedirectType,
  redirect,
  permanentRedirect,
  notFound,
  forbidden,
  unauthorized,

  // Internal-error predicates and rethrow.
  //
  // These are environment-agnostic (no React hooks or browser globals).
  //
  // Ported from Next.js:
  //   https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/navigation.react-server.ts
  // where `unstable_rethrow` is also re-exported in the react-server build.
  isRedirectError,
  isNextRouterError,
  isBailoutToCSRError,
  isDynamicServerError,
  BailoutToCSRError,
  DynamicServerError,
  unstable_rethrow,
} from "./navigation-server.js";

export { ReadonlyURLSearchParams } from "./readonly-url-search-params.js";

// `unstable_isUnrecognizedActionError` is client-only: server actions cannot
// fail with "unrecognized action" inside the React-server render path because
// they execute synchronously against the action manifest. Calling this from a
// Server Component is always a programming error.
//
// Ported from Next.js:
//   https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/navigation.react-server.ts
// which throws the same diagnostic message from the react-server condition.
export function unstable_isUnrecognizedActionError(): boolean {
  throw new Error("`unstable_isUnrecognizedActionError` can only be used on the client.");
}
