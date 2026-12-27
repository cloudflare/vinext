import { decodePercentEncodedUnreserved } from "../routing/utils.js";

/**
 * Replace the address bar's pathname with the spelling the server rendered.
 *
 * The server decodes percent-encoded unreserved pathname characters at the
 * request boundary, so `/%61bout` renders as `/about`. Browsers keep the raw
 * spelling in `location`, which `usePathname()`, `useRouter().asPath`, and
 * basePath stripping would otherwise read back on hydration and disagree
 * with the server. The client entries import this before any runtime or user
 * module, as Next.js's App Router writes the server's canonical URL into
 * history on hydration.
 */
function replaceLocationWithCanonicalPathname(): void {
  const { hash, pathname, search } = window.location;
  const canonicalPathname = decodePercentEncodedUnreserved(pathname);
  if (canonicalPathname === pathname) return;
  window.history.replaceState(window.history.state, "", canonicalPathname + search + hash);
}

replaceLocationWithCanonicalPathname();
