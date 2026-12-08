/**
 * App Router loader for `<Script strategy="beforeInteractive">` queue records
 * (`(self.__next_s=self.__next_s||[]).push([src | 0, props])`).
 *
 * Ported from cloudflare/vinext#2566. Next.js loads the records in order
 * before hydrating (packages/next/src/client/app-bootstrap.ts,
 * `loadScriptsInSequence`); vinext also loads records a streamed Suspense
 * boundary pushes after the bootstrap started, and reports their load to the
 * hydrating `<Script>`.
 */
import { describe, expect, it, vi } from "vite-plus/test";
import {
  BEFORE_INTERACTIVE_RUNTIME_ATTR,
  loadBeforeInteractiveRuntimeRecords,
  type AppBeforeInteractiveScriptRuntime,
} from "../packages/vinext/src/server/app-before-interactive-runtime.js";
import { loadedScripts, scriptCache } from "../packages/vinext/src/shims/script-loader.js";

type RuntimeRecord = [src: string | 0, props: Record<string, unknown>];

type RuntimeScope = {
  __next_s: RuntimeRecord[];
  __VINEXT_APP_SCRIPT__?: AppBeforeInteractiveScriptRuntime;
};

type MockScript = {
  attrs: Record<string, string>;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  src: string;
  text: string;
  async: boolean;
  defer: boolean;
  noModule: boolean;
  onload: ((event: Event) => void) | null;
  onerror: ((error: unknown) => void) | null;
};

type MockElement = { id: string; getAttribute(name: string): string | null };

function createElementStub(id: string, attributes: Record<string, string>): MockElement {
  return { id, getAttribute: (name) => attributes[name] ?? null };
}

function createRuntimeDocument(
  onAppend?: (script: MockScript) => void,
  existing: { selector: string; elements: MockElement[] }[] = [],
) {
  const scripts: MockScript[] = [];
  return {
    scripts,
    document: {
      createElement(): MockScript {
        return {
          attrs: {},
          setAttribute(name, value) {
            this.attrs[name] = value;
          },
          removeAttribute(name) {
            delete this.attrs[name];
          },
          src: "",
          text: "",
          async: true,
          defer: false,
          noModule: false,
          onload: null,
          onerror: null,
        };
      },
      head: {
        appendChild(script: MockScript) {
          scripts.push(script);
          onAppend?.(script);
        },
      },
      querySelectorAll(selector: string): MockElement[] {
        return existing.find((entry) => entry.selector === selector)?.elements ?? [];
      },
    },
  };
}

describe("App beforeInteractive runtime records", () => {
  it("loads queued records in order, each after the previous one loaded", async () => {
    const scope: RuntimeScope = {
      __next_s: [
        ["/first.js", { id: "first" }],
        [0, { id: "second", children: "window.second = true" }],
      ],
    };
    const { document, scripts } = createRuntimeDocument((script) => {
      if (script.src) queueMicrotask(() => script.onload?.(new Event("load")));
    });

    await loadBeforeInteractiveRuntimeRecords(scope, document);

    expect(scripts.map((script) => script.src || script.text)).toEqual([
      "/first.js",
      "window.second = true",
    ]);
    expect(scripts[0]?.attrs).toMatchObject({ id: "first", "data-vinext-script-status": "loaded" });
    // `children` is the body, never an attribute.
    expect(scripts[1]?.attrs).toEqual({ id: "second" });
    expect(loadedScripts.has("first")).toBe(true);
    expect(loadedScripts.has("second")).toBe(true);
  });

  // Next.js's loadScriptsInSequence chains the records with reduce, so a
  // failed record skips every later one, and only hydration still runs.
  // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/client/app-bootstrap.ts
  it("stops at an initial source that fails, as Next.js's sequence does", async () => {
    const scope: RuntimeScope = {
      __next_s: [
        ["/missing.js", {}],
        [0, { children: "window.afterFailure = true" }],
      ],
    };
    const error = new Error("blocked script");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { document, scripts } = createRuntimeDocument((script) => {
      if (script.src) queueMicrotask(() => script.onerror?.(error));
    });

    await loadBeforeInteractiveRuntimeRecords(scope, document);

    expect(scripts).toHaveLength(1);
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(error);
    consoleError.mockRestore();
  });

  it("still loads a record a streamed boundary pushes after the sequence failed", async () => {
    // Next.js loads no late record at all; vinext loads each as it arrives,
    // outside the document's sequence.
    const scope: RuntimeScope = { __next_s: [["/missing.js", {}]] };
    const error = new Error("blocked script");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { document, scripts } = createRuntimeDocument((script) => {
      if (script.src) queueMicrotask(() => script.onerror?.(error));
    });

    await loadBeforeInteractiveRuntimeRecords(scope, document);
    scope.__next_s.push([0, { children: "window.late = true" }]);

    await vi.waitFor(() => expect(scripts).toHaveLength(2));
    expect(scripts[1]?.text).toBe("window.late = true");
    consoleError.mockRestore();
  });

  it("publishes a rejected source load, and rejects the later sources it skips", async () => {
    const scope: RuntimeScope = {
      __next_s: [
        ["/failed.js", {}],
        ["/skipped.js", {}],
      ],
    };
    const error = new Error("failed runtime script");
    const onReady = vi.fn();
    const onError = vi.fn();
    const onSkippedError = vi.fn();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { document, scripts } = createRuntimeDocument((script) => {
      if (script.src) queueMicrotask(() => script.onerror?.(error));
    });

    const bootstrap = loadBeforeInteractiveRuntimeRecords(scope, document);
    await vi.waitFor(() => expect(scriptCache.get("/failed.js")).toBeInstanceOf(Promise));
    scope.__VINEXT_APP_SCRIPT__?.("src:/failed.js", { src: "/failed.js", onReady, onError });
    // A remount subscribes again; the failure is reported once.
    scope.__VINEXT_APP_SCRIPT__?.("src:/failed.js", { src: "/failed.js", onReady, onError });
    scope.__VINEXT_APP_SCRIPT__?.("src:/skipped.js", {
      src: "/skipped.js",
      onReady,
      onError: onSkippedError,
    });
    await bootstrap;
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(error));
    await vi.waitFor(() => expect(onSkippedError).toHaveBeenCalledWith(error));

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onReady).not.toHaveBeenCalled();
    expect(scripts).toHaveLength(1);
    expect(scripts[0]?.attrs["data-vinext-script-status"]).toBe("error");
    consoleError.mockRestore();
  });

  it("waits for records pushed while an initial source is loading", async () => {
    const scope: RuntimeScope = { __next_s: [["/blocking.js", {}]] };
    let resolveBlockingScript: (() => void) | undefined;
    const { document, scripts } = createRuntimeDocument((script) => {
      if (script.src === "/blocking.js") {
        resolveBlockingScript = () => script.onload?.(new Event("load"));
      }
    });

    let bootstrapResolved = false;
    const bootstrap = loadBeforeInteractiveRuntimeRecords(scope, document).then(() => {
      bootstrapResolved = true;
    });
    await vi.waitFor(() => expect(resolveBlockingScript).toBeTypeOf("function"));

    scope.__next_s.push(["/streamed.js", {}]);
    resolveBlockingScript?.();
    await vi.waitFor(() => expect(scripts).toHaveLength(2));

    expect(bootstrapResolved).toBe(false);
    scripts[1]?.onload?.(new Event("load"));
    await bootstrap;
    expect(scripts[1]?.src).toBe("/streamed.js");
  });

  it("loads a record a streamed boundary pushes after the bootstrap resolved", async () => {
    const scope: RuntimeScope = { __next_s: [] };
    const { document, scripts } = createRuntimeDocument();

    await loadBeforeInteractiveRuntimeRecords(scope, document);
    scope.__next_s.push([0, { id: "late-inline", children: "window.late = true" }]);

    await vi.waitFor(() => expect(scripts).toHaveLength(1));
    expect(scripts[0]?.text).toBe("window.late = true");
    expect(loadedScripts.has("late-inline")).toBe(true);
  });

  it("reports a pending record's load to a hydrating Script subscriber", async () => {
    const scope: RuntimeScope = { __next_s: [["/pending-ready.js", { id: "pending-ready" }]] };
    let finishLoad: (() => void) | undefined;
    const { document } = createRuntimeDocument((script) => {
      finishLoad = () => script.onload?.(new Event("load"));
    });

    const bootstrap = loadBeforeInteractiveRuntimeRecords(scope, document);
    await vi.waitFor(() => expect(finishLoad).toBeTypeOf("function"));
    const onReady = vi.fn();
    scope.__VINEXT_APP_SCRIPT__?.("id:pending-ready", { src: "/pending-ready.js", onReady });
    expect(onReady).not.toHaveBeenCalled();

    finishLoad?.();
    await bootstrap;
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledTimes(1));
  });

  it("tells the Script shim whether a record element was server-rendered", async () => {
    const scope: RuntimeScope = { __next_s: [] };
    const { document } = createRuntimeDocument(undefined, [
      {
        selector: `script[${BEFORE_INTERACTIVE_RUNTIME_ATTR}]`,
        elements: [createElementStub("", { [BEFORE_INTERACTIVE_RUNTIME_ATTR]: "id:streamed" })],
      },
    ]);

    await loadBeforeInteractiveRuntimeRecords(scope, document);

    expect(scope.__VINEXT_APP_SCRIPT__?.("id:streamed")).toBe(true);
    expect(scope.__VINEXT_APP_SCRIPT__?.("id:hoisted")).toBe(false);
  });

  it("caches the shell's hoisted scripts by id or src", async () => {
    const scope: RuntimeScope = { __next_s: [] };
    const { document } = createRuntimeDocument(undefined, [
      {
        selector: '[data-nscript="beforeInteractive"]',
        elements: [
          createElementStub("hoisted-by-id", {}),
          createElementStub("", { src: "/hoisted-by-src.js" }),
        ],
      },
    ]);

    await loadBeforeInteractiveRuntimeRecords(scope, document);

    expect(loadedScripts.has("hoisted-by-id")).toBe(true);
    expect(loadedScripts.has("/hoisted-by-src.js")).toBe(true);
  });

  it("materializes contextual nonces and numeric attributes", async () => {
    const scope: RuntimeScope = {
      __next_s: [
        [
          0,
          {
            children: "window.attributesLoaded = true",
            nonce: "context-nonce",
            "data-version": 2,
            async: false,
          },
        ],
      ],
    };
    const { document, scripts } = createRuntimeDocument();

    await loadBeforeInteractiveRuntimeRecords(scope, document);

    expect(scripts[0]?.attrs).toEqual({
      nonce: "context-nonce",
      "data-version": "2",
    });
    expect(scripts[0]?.async).toBe(false);
  });
});
