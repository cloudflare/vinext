import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  createConsoleErrorStack,
  formatConsoleArgs,
  getConsoleErrorValue,
  parseConsoleArgs,
} from "../packages/vinext/src/client/dev-console-error.js";
import {
  dismissOverlay,
  expandOverlay,
  getOverlaySnapshot,
  minimizeOverlay,
  reportToOverlay,
} from "../packages/vinext/src/client/dev-error-overlay-store.js";

// Ported from Next.js's console argument handling:
// packages/next/src/client/lib/console.ts
// packages/next/src/next-devtools/userspace/app/errors/intercept-console-error.ts

// React 19's attribute-only hydration mismatch, as react-dom logs it.
const REACT_ATTRIBUTE_MISMATCH_ARGS = [
  "A tree hydrated but some attributes of the server rendered HTML didn't match the client properties. This won't be patched up. This can happen if a SSR-ed Client Component used:\n\n- A server/client branch `if (typeof window !== 'undefined')`.\n\nIt can also happen if the client has a browser extension installed which messes with the HTML before React loaded.\n\n%s%s",
  "https://react.dev/link/hydration-mismatch",
  '\n\n  <AttributeMismatch>\n    <button\n      data-testid="attribute-mismatch-button"\n+     aria-label="light"\n-     aria-label="auto"\n      aria-live="polite"\n    >\n',
];

describe("formatConsoleArgs", () => {
  it("keeps React's hydration message, docs link and attribute diff", () => {
    const message = formatConsoleArgs(REACT_ATTRIBUTE_MISMATCH_ARGS);
    expect(message).toContain(
      "A tree hydrated but some attributes of the server rendered HTML didn't match the client properties. This won't be patched up.",
    );
    expect(message).toContain(
      "messes with the HTML before React loaded.\n\nhttps://react.dev/link/hydration-mismatch\n\n  <AttributeMismatch>",
    );
    expect(message).toContain('+     aria-label="light"\n-     aria-label="auto"');
    expect(message).not.toContain("%s");
  });

  it("substitutes %s, %d, %i and %f", () => {
    expect(formatConsoleArgs(["trigger an console <%s>", "error"])).toBe(
      "trigger an console <error>",
    );
    expect(formatConsoleArgs(["%d items, %i left, %f%%", "3.7", 2, "1.5"])).toBe(
      "3 items, 2 left, 1.5%%",
    );
  });

  it("formats %o values and appends arguments the message doesn't consume", () => {
    expect(formatConsoleArgs(["value: %o", ["a", 1]])).toBe('value: ["a",1]');
    expect(formatConsoleArgs(["prefix:", new Error("boom")])).toBe("prefix: Error: boom");
    expect(formatConsoleArgs([new Error("boom"), "after"])).toBe('Error: boom "after"');
    expect(formatConsoleArgs(["nested %o", [[1]]])).toBe("nested [[...]]");
  });

  it("wraps %c-styled text in brackets", () => {
    expect(formatConsoleArgs(["%c%s%c ssr console error", "color: red", " Server ", ""])).toBe(
      "[ Server ] ssr console error",
    );
  });

  it("leaves an unknown or unmatched placeholder as written", () => {
    expect(formatConsoleArgs(["100%x done", "extra"])).toBe('100%x done "extra"');
    expect(formatConsoleArgs(["missing %s"])).toBe("missing %s");
  });
});

describe("parseConsoleArgs", () => {
  it("reads the environment and error of a log React replays from the server", () => {
    const error = new Error("server failure");
    expect(
      parseConsoleArgs([
        "%c%s%c%o\n\n%s\n\n%s\n",
        "background: #e6e6e6",
        " Server ",
        "",
        error,
        "The above error occurred in the <Page> component.",
      ]),
    ).toEqual({ environmentName: "Server", error });
  });

  it("returns nothing for an ordinary console.error call", () => {
    expect(parseConsoleArgs(["plain %s", "message"])).toEqual({
      environmentName: null,
      error: null,
    });
  });
});

describe("getConsoleErrorValue", () => {
  it("takes a replayed server error, then a first Error argument, then the second argument", () => {
    const replayed = new Error("replayed");
    expect(getConsoleErrorValue(["%c%s%c%o", "", " Server ", "", replayed])).toBe(replayed);

    const first = new Error("first");
    expect(getConsoleErrorValue([first, "details"])).toBe(first);

    // React's default error logging: console.error("%o\n\n%s", error, ...).
    const logged = new Error("logged");
    expect(getConsoleErrorValue(["%o\n\n%s", logged, "The above error occurred"])).toBe(logged);

    expect(getConsoleErrorValue(REACT_ATTRIBUTE_MISMATCH_ARGS)).toBe(
      "https://react.dev/link/hydration-mismatch",
    );
  });
});

describe("createConsoleErrorStack", () => {
  it("leaves a multi-line message out of the frames and appends the owner stack", () => {
    const message = "line one\n+ added\n- removed";
    const stack = createConsoleErrorStack(
      {
        name: "Error",
        message,
        stack: `Error: ${message}\n    at error (http://localhost/vinext/dev-error-overlay.js:1:1)`,
      },
      "\n    at button (<anonymous>)\n    at AttributeMismatch (http://localhost/app/attribute-mismatch.tsx:10:5)",
    );
    expect(stack).toBe(
      "Error: line one\n" +
        "    at error (http://localhost/vinext/dev-error-overlay.js:1:1)\n" +
        "    at button (<anonymous>)\n" +
        "    at AttributeMismatch (http://localhost/app/attribute-mismatch.tsx:10:5)",
    );
  });

  it("keeps a stack without the message header, as SpiderMonkey writes it", () => {
    expect(
      createConsoleErrorStack(
        { name: "Error", message: "boom", stack: "onClick@http://localhost/page.tsx:7:17\n" },
        null,
      ),
    ).toBe("Error: boom\nonClick@http://localhost/page.tsx:7:17");
  });

  it("returns the error's stack unchanged when there is nothing to add", () => {
    expect(
      createConsoleErrorStack({ name: "Error", message: "boom", stack: undefined }, null),
    ).toBe(undefined);
  });
});

describe("reportToOverlay expand option", () => {
  afterEach(() => {
    dismissOverlay();
  });

  const error = {
    source: "console-error" as const,
    name: "Error",
    message: "console message",
    stack: undefined,
    ignoredStackFrames: undefined,
    projectRoot: undefined,
    codeFrame: undefined,
    componentStack: undefined,
  };

  it("shows a console error collapsed when the overlay is closed or minimized", () => {
    reportToOverlay(error, { expand: false });
    expect(getOverlaySnapshot()).toMatchObject({ minimized: true, index: 0 });
    expect(getOverlaySnapshot().errors).toHaveLength(1);

    reportToOverlay(error, { expand: false });
    expect(getOverlaySnapshot()).toMatchObject({ minimized: true, index: 1 });
  });

  it("keeps an open overlay open, and other errors still expand it", () => {
    reportToOverlay({ ...error, source: "uncaught" });
    expect(getOverlaySnapshot().minimized).toBe(false);
    reportToOverlay(error, { expand: false });
    expect(getOverlaySnapshot()).toMatchObject({ minimized: false, index: 1 });

    minimizeOverlay();
    reportToOverlay({ ...error, source: "window-error" });
    expect(getOverlaySnapshot().minimized).toBe(false);

    minimizeOverlay();
    reportToOverlay(error, { expand: false });
    expect(getOverlaySnapshot().minimized).toBe(true);
    expandOverlay();
    expect(getOverlaySnapshot().errors).toHaveLength(4);
  });
});
