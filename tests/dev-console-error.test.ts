import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  captureErrorOwnerStack,
  createConsoleErrorDedupeKey,
  createConsoleErrorStack,
  errorToString,
  formatConsoleArgs,
  getConsoleErrorValue,
  getStackIgnoringStrictMode,
  parseConsoleArgs,
  stripEnvironmentPrefix,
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

  it("shows no stack when the error's stack has no frame", () => {
    // V8's stack with Error.stackTraceLimit = 0: only its header.
    expect(
      createConsoleErrorStack({ name: "Error", message: "boom", stack: "Error: boom" }, null),
    ).toBe(undefined);
    // A header captured before the message changed, and no frame.
    expect(
      createConsoleErrorStack({ name: "Error", message: "new", stack: "Error: old" }, null),
    ).toBe(undefined);
    // React's owner stack still shows, under the current header.
    expect(
      createConsoleErrorStack(
        { name: "Error", message: "boom", stack: "Error: boom" },
        "\n    at Owner (http://localhost/app/owner.tsx:1:1)",
      ),
    ).toBe("Error: boom\n    at Owner (http://localhost/app/owner.tsx:1:1)");
  });

  it("doesn't take a stale header that only starts with the current one for the header", () => {
    // Captured as "Error: boom old" with Error.stackTraceLimit = 0, and the
    // message later changed to "boom": no frame, so no stack.
    expect(
      createConsoleErrorStack({ name: "Error", message: "boom", stack: "Error: boom old" }, null),
    ).toBe(undefined);
    expect(
      createConsoleErrorStack(
        {
          name: "Error",
          message: "boom",
          stack: "Error: boom old\n    at onClick (http://localhost/app/page.tsx:7:17)",
        },
        null,
      ),
    ).toBe("Error: boom\n    at onClick (http://localhost/app/page.tsx:7:17)");
  });

  it("keeps only the frames of a stack captured before the message changed", () => {
    expect(
      createConsoleErrorStack(
        {
          name: "Error",
          message: "new",
          stack: "Error: old\n    at onClick (http://localhost/app/page.tsx:7:17)",
        },
        null,
      ),
    ).toBe("Error: new\n    at onClick (http://localhost/app/page.tsx:7:17)");
  });

  it("keeps the stack of an Error with an empty message, whose header has no colon", () => {
    // V8's stack for `new Error()`.
    const stack = "Error\n    at onClick (http://localhost/app/page.tsx:7:17)";
    expect(
      createConsoleErrorStack(
        { name: "Error", message: "", stack },
        "\n    at Owner (http://localhost/app/owner.tsx:1:1)",
      ),
    ).toBe(`${stack}\n    at Owner (http://localhost/app/owner.tsx:1:1)`);
  });
});

// Ported from Next.js's dev-overlay/shared.ts (mergeErrorEvent,
// getStackIgnoringStrictMode).
describe("createConsoleErrorDedupeKey", () => {
  const renderStack = (below: string) =>
    "Error: boom\n" +
    "    at error (http://localhost/vinext/dev-error-overlay.js:1:1)\n" +
    "    at Page (http://localhost/app/page.tsx:4:11)\n" +
    "    at Object.react_stack_bottom_frame (http://localhost/react-dom.js:10:1)\n" +
    below;

  it("ignores the React frames below the bottom frame, which StrictMode changes", () => {
    const mount = renderStack(
      "    at mountIndeterminateComponent (http://localhost/react-dom.js:20:1)",
    );
    const update = renderStack(
      "    at updateFunctionComponent (http://localhost/react-dom.js:30:1)",
    );
    expect(getStackIgnoringStrictMode(mount)).toBe(getStackIgnoringStrictMode(update));
    expect(createConsoleErrorDedupeKey("Error: boom", mount, null)).toBe(
      createConsoleErrorDedupeKey("Error: boom", update, null),
    );
  });

  it("keeps distinct messages, call sites and owner stacks apart", () => {
    const stack = renderStack("");
    const key = createConsoleErrorDedupeKey("Error: boom", stack, null);
    expect(createConsoleErrorDedupeKey("Error: other", stack, null)).not.toBe(key);
    expect(
      createConsoleErrorDedupeKey(
        "Error: boom",
        stack.replace("page.tsx:4:11", "page.tsx:9:3"),
        null,
      ),
    ).not.toBe(key);
    expect(
      createConsoleErrorDedupeKey(
        "Error: boom",
        stack,
        "\n    at Layout (http://localhost/app/layout.tsx:3:1)",
      ),
    ).not.toBe(key);
  });

  it("compares an error's own toString(), as mergeErrorEvent compares '' + error", () => {
    const stack = renderStack("");
    const first = Object.assign(new Error("boom"), { stack, toString: () => "first" });
    const second = Object.assign(new Error("boom"), { stack, toString: () => "second" });
    expect(errorToString(first)).toBe("first");
    expect(createConsoleErrorDedupeKey(errorToString(first), stack, null)).not.toBe(
      createConsoleErrorDedupeKey(errorToString(second), stack, null),
    );
    expect(errorToString(new Error("boom"))).toBe("Error: boom");
  });

  it("coerces with the default hint, as '' + error does", () => {
    // `'' + error` calls Symbol.toPrimitive with "default"; String() with "string".
    const make = (value: string) =>
      Object.assign(new Error("boom"), {
        [Symbol.toPrimitive]: (hint: string) => (hint === "default" ? value : "same"),
      });
    expect(errorToString(make("first"))).toBe("first");
    expect(errorToString(make("first"))).not.toBe(errorToString(make("second")));
  });

  it("falls back to the default header for a value whose toString() throws", () => {
    const value = Object.assign(Object.create(null) as object, { name: "TypeError", message: "x" });
    expect(errorToString(value as { name: string; message: string })).toBe("TypeError: x");
  });
});

// Ported from Next.js's stitched-error.ts (setOwnerStackIfAvailable).
describe("captureErrorOwnerStack", () => {
  it("keeps the owner stack an error got during render for a later report outside it", () => {
    const logged = new Error("boom");
    let inRender: string | null = null;
    function OwnerStackChild(): null {
      inRender = captureErrorOwnerStack(logged);
      return null;
    }
    function OwnerStackParent() {
      return createElement(OwnerStackChild);
    }
    renderToString(createElement(OwnerStackParent));

    expect(inRender).toContain("OwnerStackParent");
    // Outside React's render captureOwnerStack() returns null; the captured
    // stack isn't replaced by it.
    expect(captureErrorOwnerStack(logged)).toBe(inRender);
    expect(captureErrorOwnerStack(new Error("boom"))).toBe(null);
    expect(captureErrorOwnerStack(null)).toBe(null);
  });
});

describe("stripEnvironmentPrefix", () => {
  it("drops the badge text a replayed server log formats to", () => {
    expect(
      stripEnvironmentPrefix(
        formatConsoleArgs(["%c%s%c ssr console error", "color: red", " Server ", ""]),
        "Server",
      ),
    ).toBe("ssr console error");
    expect(stripEnvironmentPrefix("[ Server ] kept", null)).toBe("[ Server ] kept");
    expect(stripEnvironmentPrefix("plain message", "Server")).toBe("plain message");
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

  it("drops a report whose dedupe key an entry already has", () => {
    const first = reportToOverlay({ ...error, dedupeKey: "same" }, { expand: false });
    expect(first.inserted).toBe(true);
    // The duplicate names the entry it matched.
    expect(reportToOverlay({ ...error, dedupeKey: "same" }, { expand: false })).toEqual({
      id: first.id,
      inserted: false,
    });
    expect(getOverlaySnapshot().errors).toHaveLength(1);

    reportToOverlay({ ...error, dedupeKey: "other" }, { expand: false });
    expect(getOverlaySnapshot().errors).toHaveLength(2);

    // Once dismissed, the same issue shows again.
    dismissOverlay();
    expect(reportToOverlay({ ...error, dedupeKey: "same" }, { expand: false }).inserted).toBe(true);
  });

  it("matches a key across a Console Error and a runtime report, but not between runtime reports", () => {
    const consoleEntry = reportToOverlay({ ...error, dedupeKey: "k" }, { expand: false });
    expect(reportToOverlay({ ...error, source: "window-error", dedupeKey: "k" })).toEqual({
      id: consoleEntry.id,
      inserted: false,
    });
    dismissOverlay();

    const caught = reportToOverlay({ ...error, source: "caught", dedupeKey: "k" });
    expect(reportToOverlay({ ...error, source: "uncaught", dedupeKey: "k" }).inserted).toBe(true);
    expect(reportToOverlay({ ...error, dedupeKey: "k" }, { expand: false })).toEqual({
      id: caught.id,
      inserted: false,
    });
    expect(getOverlaySnapshot().errors).toHaveLength(2);
  });
});
