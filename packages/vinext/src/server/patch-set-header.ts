import type { ServerResponse } from "node:http";

// Ported from Next.js: packages/next/src/server/lib/patch-set-header.ts
// https://github.com/vercel/next.js/blob/v16.2.6/packages/next/src/server/lib/patch-set-header.ts

const PATCHED_SET_HEADER = Symbol("vinext.patchSetHeaderWithCookieSupport");

type SetHeaderPatch = {
  /** The response's own `setHeader`, from before the patch. */
  setHeader: ServerResponse["setHeader"];
  readonly middlewareCookies: readonly string[];
};

type PatchableResponse = ServerResponse & { [PATCHED_SET_HEADER]?: SetHeaderPatch };

/**
 * Ensure cookies set in middleware are merged and not overridden by Pages API
 * routes or getServerSideProps.
 *
 * Middleware headers are already on `res` when user code runs, so a plain
 * `res.setHeader("Set-Cookie", ...)` would drop middleware's cookies. Like
 * Next.js, middleware cookies stay first unless the new value is (a prefix
 * of) those cookies, Set-Cookie values are deduped, and a setHeader() after
 * the headers were sent is a no-op.
 */
export function patchSetHeaderWithCookieSupport(
  res: ServerResponse,
  middlewareCookies: readonly string[],
): void {
  const patchable = res as PatchableResponse;
  if (patchable[PATCHED_SET_HEADER]) return;
  const patch: SetHeaderPatch = { setHeader: res.setHeader.bind(res), middlewareCookies };
  Object.defineProperty(res, PATCHED_SET_HEADER, { value: patch });

  res.setHeader = (name, value) => {
    // Rendering the error page after a failed render can set headers late.
    if (res.headersSent) return res;

    const cookies = patch.middlewareCookies;
    if (name.toLowerCase() === "set-cookie") {
      if (
        cookies.length === 0 ||
        !Array.isArray(value) ||
        !value.every((cookie, i) => cookie === cookies[i])
      ) {
        value = [
          ...new Set([
            ...cookies,
            ...(typeof value === "string" ? [value] : Array.isArray(value) ? value : []),
          ]),
        ];
      }
    }

    return patch.setHeader(name, value);
  };
}

/**
 * Set a header past the middleware-cookie merge, for vinext restoring the
 * values a response had before it flushed middleware headers. Going through
 * the patch would put the flushed middleware cookies back ahead of them, and
 * the next flush would add them a second time.
 */
export function setHeaderWithoutCookieMerge(
  res: ServerResponse,
  name: string,
  value: number | string | readonly string[],
): void {
  const patch = (res as PatchableResponse)[PATCHED_SET_HEADER];
  if (patch) patch.setHeader(name, value);
  else res.setHeader(name, value);
}
