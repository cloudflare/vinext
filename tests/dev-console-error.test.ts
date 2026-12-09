import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  formatConsoleArgs,
  parseConsoleArgs,
} from "../packages/vinext/src/client/dev-console-args.js";
import {
  dismissOverlay,
  getOverlaySnapshot,
  minimizeOverlay,
  reportToOverlay,
} from "../packages/vinext/src/client/dev-error-overlay-store.js";

function overlayError(message: string, source: "console" | "caught") {
  return {
    source,
    name: "Error",
    message,
    stack: undefined,
    ignoredStackFrames: undefined,
    projectRoot: undefined,
    codeFrame: undefined,
    componentStack: undefined,
  };
}

describe("console.error in the dev overlay (#2705)", () => {
  afterEach(() => dismissOverlay());

  it("formats a React hydration warning with its component diff", () => {
    // React 19's attribute mismatch passes its diff through `%s`.
    const message = formatConsoleArgs([
      "A tree hydrated but some attributes of the server rendered HTML didn't match the client properties. This won't be patched up.%s",
      '\n  <button\n+   aria-label="light"\n-   aria-label="auto"\n  >',
    ]);
    expect(message).toContain("didn't match the client properties");
    expect(message).toContain('+   aria-label="light"');
    expect(message).toContain('-   aria-label="auto"');
    expect(formatConsoleArgs(["%c styled", "color: red", 1, { a: "b" }])).toBe(
      '[ styled 1 {a: "b"}',
    );
  });

  it("separates the entries of a logged object", () => {
    // Next.js quotes a key only when JSON.stringify escapes it
    // (client/lib/console.ts:34-38), so `c-d` prints bare and `q"k` quoted.
    expect(formatConsoleArgs(["state %o", { a: 1, b: 2, "c-d": [1, 2], 'q"k': 3 }])).toBe(
      'state {a: 1, b: 2, c-d: [...], "q\\"k": 3}',
    );
  });

  it("reads the environment and the error of a log React replays from the server", () => {
    const error = new Error("server boom");
    expect(
      parseConsoleArgs(["%c%s%c%o\n\n%s\n\n%s\n", "background: #e6e6e6", " Server ", "", error]),
    ).toEqual({ environmentName: "Server", error });
    expect(parseConsoleArgs(["plain", 1])).toEqual({ environmentName: null, error: null });
  });

  it("collapses a console error, and leaves an open dialog on the error it shows", () => {
    // Like Next.js's collapsed "Console Error" issue.
    reportToOverlay(overlayError("first warning", "console"), { expand: false });
    expect(getOverlaySnapshot()).toMatchObject({ index: 0, minimized: true });
    expect(getOverlaySnapshot().errors).toHaveLength(1);

    reportToOverlay(overlayError("runtime failure", "caught"));
    expect(getOverlaySnapshot()).toMatchObject({ index: 1, minimized: false });

    reportToOverlay(overlayError("second warning", "console"), { expand: false });
    expect(getOverlaySnapshot()).toMatchObject({ index: 1, minimized: false });
    expect(getOverlaySnapshot().errors).toHaveLength(3);

    minimizeOverlay();
    reportToOverlay(overlayError("third warning", "console"), { expand: false });
    expect(getOverlaySnapshot().minimized).toBe(true);
  });

  it("lists an error reported both to the console and as thrown once", () => {
    // Like Next.js's mergeErrorEvent: a replayed server log of the error the
    // payload throws, or a logged error that is then thrown.
    const logged = { ...overlayError("boom", "console"), dedupeKey: "Error: boom\nat a" };
    const consoleId = reportToOverlay(logged, { expand: false });
    const thrownId = reportToOverlay({
      ...overlayError("boom", "caught"),
      dedupeKey: "Error: boom\nat a",
    });
    expect(thrownId).toBe(consoleId);
    expect(getOverlaySnapshot().errors).toHaveLength(1);
    expect(getOverlaySnapshot()).toMatchObject({ index: 0, minimized: false });
    expect(getOverlaySnapshot().errors[0]?.source).toBe("caught");

    // A later console report of a listed error adds nothing.
    expect(reportToOverlay(logged, { expand: false })).toBe(consoleId);
    expect(getOverlaySnapshot().errors).toHaveLength(1);
  });
});
