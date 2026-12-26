// The errors thrown by redirect(), permanentRedirect(),
// notFound(), forbidden() and unauthorized() must carry the same digest (and
// message) as Next.js's, because libraries such as next-safe-action carry a
// copy of Next.js's isRedirectError and read the digest's five parts.
//
// Next.js: packages/next/src/client/components/redirect.ts (getRedirectError,
// redirect, permanentRedirect) and redirect-error.ts (isRedirectError);
// not-found.ts, forbidden.ts, unauthorized.ts.
import { createRequire } from "node:module";
import { describe, expect, it } from "vite-plus/test";
import { setHeadersAccessPhase } from "../packages/vinext/src/shims/headers.js";
import {
  forbidden,
  notFound,
  permanentRedirect,
  redirect,
  unauthorized,
} from "../packages/vinext/src/shims/navigation-errors.js";

const require = createRequire(import.meta.url);
// Real Next.js's own predicate, the one third-party libraries copy.
const { isRedirectError: nextIsRedirectError } =
  require("next/dist/client/components/redirect-error.js") as {
    isRedirectError: (error: unknown) => boolean;
  };

function caught(fn: () => never): Error & { digest: string } {
  try {
    fn();
  } catch (error) {
    return error as Error & { digest: string };
  }
  throw new Error("expected a throw");
}

describe("navigation error digests match Next.js", () => {
  it("redirect() outside a Server Action", () => {
    const error = caught(() => redirect("/a?b=1"));
    expect(error.message).toBe("NEXT_REDIRECT");
    expect(nextIsRedirectError(error)).toBe(true);
    expect(error.digest).toBe("NEXT_REDIRECT;replace;/a?b=1;307;");
  });

  it("permanentRedirect()", () => {
    const error = caught(() => permanentRedirect("/a?b=1"));
    expect(nextIsRedirectError(error)).toBe(true);
    expect(error.digest).toBe("NEXT_REDIRECT;replace;/a?b=1;308;");
  });

  it("redirect() and permanentRedirect() inside a Server Action", () => {
    const previous = setHeadersAccessPhase("action");
    try {
      const temporary = caught(() => redirect("/a?b=1"));
      expect(nextIsRedirectError(temporary)).toBe(true);
      expect(temporary.digest).toBe("NEXT_REDIRECT;push;/a?b=1;307;");
      const permanent = caught(() => permanentRedirect("/a?b=1"));
      expect(nextIsRedirectError(permanent)).toBe(true);
      expect(permanent.digest).toBe("NEXT_REDIRECT;push;/a?b=1;308;");
    } finally {
      setHeadersAccessPhase(previous);
    }
  });

  it("notFound(), forbidden() and unauthorized() use the digest as the message", () => {
    expect(caught(notFound).message).toBe("NEXT_HTTP_ERROR_FALLBACK;404");
    expect(caught(forbidden).message).toBe("NEXT_HTTP_ERROR_FALLBACK;403");
    expect(caught(unauthorized).message).toBe("NEXT_HTTP_ERROR_FALLBACK;401");
  });
});
