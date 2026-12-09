import { describe, expect, it, vi } from "vite-plus/test";
import { createProdOnCaughtError } from "../packages/vinext/src/server/app-browser-error.js";
import DefaultGlobalError from "../packages/vinext/src/shims/default-global-error.js";

// Ported from cloudflare/vinext#4793. Next.js's onCaughtError
// (client/react-client-callbacks/error-boundary-callbacks.ts) treats a
// boundary whose error component is the built-in global error as implicit, so
// an app without app/global-error.tsx reports the error as uncaught.
describe("prodOnCaughtError with the default global-error boundary", () => {
  it("routes the default global-error boundary through the uncaught handler", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const onImplicitRootError = vi.fn();
      const handler = createProdOnCaughtError(onImplicitRootError);
      const err = new Error("render error with no global-error file");
      const errorInfo = {
        componentStack: "\n    at Page",
        errorBoundary: {
          props: { isGlobalErrorBoundary: true, fallback: DefaultGlobalError },
        },
      };

      handler(err, errorInfo);

      expect(onImplicitRootError).toHaveBeenCalledWith(err, errorInfo);
      expect(consoleSpy).not.toHaveBeenCalled();
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("keeps a user global-error boundary on the caught-error path", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const onImplicitRootError = vi.fn();
      const handler = createProdOnCaughtError(onImplicitRootError);
      const err = new Error("render error with a global-error file");

      handler(err, {
        componentStack: "\n    at Page",
        errorBoundary: {
          props: { isGlobalErrorBoundary: true, fallback: function GlobalError() {} },
        },
      });

      expect(onImplicitRootError).not.toHaveBeenCalled();
      expect(consoleSpy.mock.calls.map((args) => args[0])).toContain(err);
    } finally {
      consoleSpy.mockRestore();
    }
  });
});
