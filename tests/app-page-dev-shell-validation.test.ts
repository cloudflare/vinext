/**
 * Dev's static shell validation of a Cache Components page, and how its
 * errors reach the browser's overlay.
 *
 * Ported from Next.js 16.4.6: server/app-render/app-render.tsx
 * (validateStaticShell :7101-7180, validateStaticShellAtStage :7360-7580),
 * server/app-render/dynamic-rendering-validation.ts (trackDynamicAccessInStaticRoute
 * :185-288, trackDynamicHoleInStaticShell :718-784, addErrorContext :790-809,
 * getDisallowedReasonsInStaticRoute :935-990,
 * getStaticShellDisallowedDynamicReasons :992-1044),
 * server/node-environment-extensions/console-dim.external.tsx and
 * server/app-render/instant-validation/instant-config.tsx (isPageAllowedToBlock
 * :80-110); test/e2e/app-dir/instant-validation-static-shells and
 * test/e2e/app-dir/ensure-static-navigation.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { Suspense, createElement, use, type ReactNode } from "react";
import {
  RenderStage,
  createStageChunksAccumulator,
} from "../packages/vinext/src/shims/internal/staged-rendering.js";
import {
  getDevShellDisallowedReasons,
  isAppPageRouteModulesAllowedToBlock,
  supersedeDevShellValidation,
  validateDevStaticShell,
  type DevShellValidationRender,
  type ShellHole,
} from "../packages/vinext/src/server/app-page-dev-shell-validation.js";
import {
  createDevStagedDocumentRender,
  createStageReplayStream,
  renderDevShellStage,
} from "../packages/vinext/src/server/app-page-dev-staged-render.js";
import {
  MetadataBoundary,
  OutletBoundary,
  ViewportBoundary,
} from "../packages/vinext/src/shims/framework-boundaries.js";
import { RootLayoutBoundary } from "../packages/vinext/src/server/app-root-layout-boundary.js";
import { workUnitAsyncStorage } from "../packages/vinext/src/shims/internal/work-unit-async-storage.js";
import { getWorkStoreRoute } from "../packages/vinext/src/shims/internal/work-store-scope.js";
import {
  dimmedConsoleArgs,
  runWithDimmedConsole,
} from "../packages/vinext/src/server/console-dim.js";
import { dim } from "../packages/vinext/src/utils/picocolors.js";
import {
  DEV_SHELL_VALIDATION_EVENT,
  DEV_SHELL_VALIDATION_REPLAY_EVENT,
  DEV_SHELL_VALIDATION_SERVER_EVENT,
  beginDevShellValidation,
  installDevShellValidationChannel,
  reportDevShellValidationErrors,
  setDevShellValidationTransport,
  type DevShellValidationPayload,
} from "../packages/vinext/src/server/dev-shell-validation-channel.js";
import { acceptDevShellValidationPayload } from "../packages/vinext/src/client/dev-error-overlay.js";

const ROUTE = "/blocking-page-below-static";
const STACK =
  "\n    at Page (app/blocking-page-below-static/page.tsx:6:19)\n    at body (<anonymous>)";
const BODY_HOLE: ShellHole = { componentStack: STACK };
const SUSPENSE_HOLE: ShellHole = {
  componentStack:
    "\n    at Inner (app/page.tsx:3:1)\n    at Suspense (<anonymous>)\n    at body (<anonymous>)",
};
const METADATA_HOLE: ShellHole = {
  componentStack:
    "\n    at Vinext.Metadata (<anonymous>)\n    at __next_metadata_boundary__ (shims/framework-boundaries.tsx:1:1)\n    at head (<anonymous>)",
};
const VIEWPORT_HOLE: ShellHole = {
  componentStack:
    "\n    at Vinext.Viewport (<anonymous>)\n    at __next_viewport_boundary__ (shims/framework-boundaries.tsx:1:1)\n    at head (<anonymous>)",
};
const OUTLET_HOLE: ShellHole = {
  componentStack:
    "\n    at Slot (<anonymous>)\n    at Suspense (<anonymous>)\n    at __next_outlet_boundary__ (shims/framework-boundaries.tsx:1:1)\n    at body (<anonymous>)",
};

const shell = (overrides: Partial<DevShellValidationRender> = {}): DevShellValidationRender => ({
  prelude: "empty",
  holes: [BODY_HOLE],
  isServerPartial: false,
  ...overrides,
});
const fullShell = shell({ prelude: "full", holes: [] });

function reasons(
  render: DevShellValidationRender,
  options: {
    stage?: RenderStage.PrefetchRuntime | RenderStage.Static;
    allowEmptyStaticShell?: boolean;
    mustBeStatic?: boolean;
  } = {},
): Error[] {
  return getDevShellDisallowedReasons({
    route: ROUTE,
    stage: options.stage ?? RenderStage.PrefetchRuntime,
    render,
    allowEmptyStaticShell: options.allowEmptyStaticShell ?? false,
    mustBeStatic: options.mustBeStatic ?? false,
  });
}

describe("getDevShellDisallowedReasons", () => {
  it("reports a hole at PrefetchRuntime as uncached data, at the component that left it", () => {
    const [error, ...rest] = reasons(shell());
    expect(rest).toEqual([]);
    expect(error.message).toMatch(
      /^Route "\/blocking-page-below-static": Next\.js encountered uncached data during prerendering\./,
    );
    expect(error.stack).toBe(`Error: ${error.message}${STACK}`);
  });

  it("points at the owner stack where the render had one", () => {
    const owner = "\n    at Inner (app/page.tsx:9:3)";
    const [error] = reasons(shell({ holes: [{ componentStack: STACK, ownerStack: owner }] }));
    expect(error.stack).toBe(`Error: ${error.message}${owner}`);
  });

  it("reports a hole only at Static as runtime data", () => {
    const [error] = reasons(shell(), { stage: RenderStage.Static });
    expect(error.message).toMatch(
      /^Route "\/blocking-page-below-static": Next\.js encountered runtime data during prerendering\./,
    );
  });

  it("reports each blocking hole, not the ones a Suspense bounds", () => {
    const other: ShellHole = { componentStack: "\n    at Other (app/other.tsx:1:1)" };
    const errors = reasons(shell({ holes: [BODY_HOLE, SUSPENSE_HOLE, other] }));
    expect(errors.map((error) => error.stack?.endsWith(other.componentStack))).toEqual([
      false,
      true,
    ]);
  });

  it("passes a shell with a prelude, one allowed to be empty, and one with a Suspense above the body", () => {
    expect(reasons(fullShell)).toEqual([]);
    expect(reasons(shell(), { allowEmptyStaticShell: true })).toEqual([]);
    const aboveBody: ShellHole = {
      componentStack:
        "\n    at Page (app/page.tsx:1:1)\n    at Suspense (<anonymous>)\n    at html (<anonymous>)\n    at __next_root_layout_boundary__ (<anonymous>)",
    };
    expect(reasons(shell({ holes: [aboveBody] }))).toEqual([]);
  });

  it("reports what a shell whose root errored showed, and nothing more", () => {
    expect(reasons(shell({ prelude: "errored", holes: [] }))).toEqual([]);
    expect(reasons(shell({ prelude: "errored" }))[0].message).toContain("uncached data");
  });

  it("reports the sync IO that aborted the shell instead of the hole", () => {
    const syncIOError = new Error("sync IO");
    expect(reasons(shell({ syncIOError }))).toEqual([syncIOError]);
  });

  it("reports Next.js's invariant for an empty shell without a blocking hole", () => {
    const [error] = reasons(shell({ holes: [] }));
    expect(error.name).toBe("InvariantError");
    expect(error.message).toContain(
      `Route "${ROUTE}" did not produce a static shell and Next.js was unable to determine a reason.`,
    );
  });

  describe("metadata and viewport", () => {
    it("reports a viewport hole with generateViewport()'s message", () => {
      // Nothing streams before the head, so a viewport hole empties the shell.
      const [error] = reasons(shell({ prelude: "empty", holes: [VIEWPORT_HOLE] }));
      expect(error.message).toMatch(
        /^Route "\/blocking-page-below-static": Next\.js encountered uncached data in `generateViewport\(\)`\./,
      );
      const [runtime] = reasons(shell({ prelude: "empty", holes: [VIEWPORT_HOLE] }), {
        stage: RenderStage.Static,
      });
      expect(runtime.message).toContain("encountered runtime data in `generateViewport()`");
    });

    it("reports a metadata hole only when the rest of the shell is static", () => {
      const [error, ...rest] = reasons(shell({ prelude: "full", holes: [METADATA_HOLE] }));
      expect(rest).toEqual([]);
      expect(error.message).toMatch(
        /^Route "\/blocking-page-below-static": Next\.js encountered uncached data in `generateMetadata\(\)`\./,
      );
      // A body hole in a Suspense makes the page partially dynamic, which
      // lets the metadata be dynamic too.
      expect(reasons(shell({ prelude: "full", holes: [METADATA_HOLE, SUSPENSE_HOLE] }))).toEqual(
        [],
      );
      // Even a page allowed to block is told: the dynamic metadata is likely
      // a mistake.
      expect(
        reasons(shell({ prelude: "full", holes: [METADATA_HOLE] }), {
          allowEmptyStaticShell: true,
        }),
      ).toHaveLength(1);
    });

    it("ignores the metadata outlet's hole, even inside a Suspense", () => {
      expect(reasons(shell({ prelude: "full", holes: [OUTLET_HOLE, METADATA_HOLE] }))).toHaveLength(
        1,
      );
    });
  });

  describe("a route that must be fully static", () => {
    const mustBeStatic = true;

    it("reports a hole the server left even inside a Suspense", () => {
      const [error] = reasons(
        shell({ prelude: "full", holes: [SUSPENSE_HOLE], isServerPartial: true }),
        {
          mustBeStatic,
        },
      );
      expect(error.message).toMatch(
        /^Route "\/blocking-page-below-static": Next\.js encountered uncached data on a route that must be fully static\./,
      );
      const [runtime] = reasons(
        shell({ prelude: "full", holes: [SUSPENSE_HOLE], isServerPartial: true }),
        { mustBeStatic, stage: RenderStage.Static },
      );
      expect(runtime.message).toContain(
        "encountered runtime data on a route that must be fully static",
      );
    });

    it("allows a client-only hole inside a Suspense", () => {
      expect(reasons(shell({ prelude: "full", holes: [SUSPENSE_HOLE] }), { mustBeStatic })).toEqual(
        [],
      );
    });

    it("reports a client-only hole outside every Suspense as a blocking route", () => {
      const [error] = reasons(shell(), { mustBeStatic });
      expect(error.message).toContain("encountered uncached data during prerendering");
    });

    it("reports server data no hole points at, despite an opt-in", () => {
      const [error] = reasons(shell({ prelude: "full", holes: [], isServerPartial: true }), {
        mustBeStatic,
        allowEmptyStaticShell: true,
      });
      expect(error.message).toBe(
        `Route "${ROUTE}": Next.js encountered data that is not available during a static prerender, but is unable to provide a location.`,
      );
    });

    it("reports metadata and viewport holes with the static route's messages", () => {
      const errors = reasons(shell({ prelude: "full", holes: [METADATA_HOLE, VIEWPORT_HOLE] }), {
        mustBeStatic,
      });
      expect(errors.map((error) => error.message.split("\n")[0])).toEqual([
        `Route "${ROUTE}": Next.js encountered uncached data in \`generateMetadata()\` on a route that must be fully static.`,
        `Route "${ROUTE}": Next.js encountered uncached data in \`generateViewport()\` on a route that must be fully static.`,
      ]);
    });
  });
});

// The boundaries mark the stacks a real prerender's abort reports.
describe("the framework boundaries", () => {
  const never = new Promise<never>(() => {});
  function Hole(): ReactNode {
    use(never);
    return null;
  }

  async function holes(tree: ReactNode): Promise<ShellHole[]> {
    const { prerender } = await import("react-dom/static");
    const controller = new AbortController();
    const found: ShellHole[] = [];
    const pending = prerender(createElement(RootLayoutBoundary, null, tree), {
      signal: controller.signal,
      onError(_error: unknown, errorInfo?: { componentStack?: string | null }) {
        if (typeof errorInfo?.componentStack === "string") {
          found.push({ componentStack: errorInfo.componentStack });
        }
      },
    });
    setTimeout(() => controller.abort(), 0);
    await pending;
    return found;
  }

  it("tell metadata, viewport and outlet holes from body holes", async () => {
    const found = await holes(
      createElement(
        "html",
        null,
        createElement("head", null, createElement(ViewportBoundary, null, createElement(Hole))),
        createElement(
          "body",
          null,
          createElement(
            "div",
            { hidden: true },
            createElement(
              MetadataBoundary,
              null,
              createElement(Suspense, null, createElement(Hole)),
            ),
          ),
          createElement(OutletBoundary, null, createElement(Suspense, null, createElement(Hole))),
          createElement("main", null, "content"),
        ),
      ),
    );
    expect(found).toHaveLength(3);
    const errors = reasons(shell({ prelude: "empty", holes: found }));
    // Only the viewport's: the metadata waits for a static rest of the shell,
    // and the outlet only waits for them.
    expect(errors.map((error) => error.message.split("\n")[0])).toEqual([
      `Route "${ROUTE}": Next.js encountered uncached data in \`generateViewport()\`.`,
    ]);
  });
});

describe("validateDevStaticShell", () => {
  it("stops at PrefetchRuntime", async () => {
    const stages: RenderStage[] = [];
    const errors = await validateDevStaticShell({
      route: ROUTE,
      allowEmptyStaticShell: false,
      mustBeStatic: false,
      renderShell: async (stage) => {
        stages.push(stage);
        return shell();
      },
    });
    expect(stages).toEqual([RenderStage.PrefetchRuntime]);
    expect(errors[0].message).toContain("encountered uncached data");
  });

  it("validates Static once PrefetchRuntime passes", async () => {
    const stages: RenderStage[] = [];
    const errors = await validateDevStaticShell({
      route: ROUTE,
      allowEmptyStaticShell: false,
      mustBeStatic: false,
      renderShell: async (stage) => {
        stages.push(stage);
        return stage === RenderStage.PrefetchRuntime ? fullShell : shell();
      },
    });
    expect(stages).toEqual([RenderStage.PrefetchRuntime, RenderStage.Static]);
    expect(errors[0].message).toContain("encountered runtime data");
  });

  it("passes a page whose shells have preludes", async () => {
    expect(
      await validateDevStaticShell({
        route: ROUTE,
        allowEmptyStaticShell: false,
        mustBeStatic: false,
        renderShell: async () => fullShell,
      }),
    ).toEqual([]);
  });

  it("renders nothing for a superseded validation", async () => {
    let renders = 0;
    const renderShell = async () => {
      renders++;
      return shell();
    };
    const first = supersedeDevShellValidation(ROUTE);
    const second = supersedeDevShellValidation(ROUTE);
    expect(first.signal.aborted).toBe(true);
    expect(
      await validateDevStaticShell({
        route: ROUTE,
        allowEmptyStaticShell: false,
        mustBeStatic: false,
        renderShell,
        signal: first.signal,
      }),
    ).toEqual([]);
    expect(renders).toBe(0);
    first.done();
    second.done();
    expect(second.signal.aborted).toBe(false);
  });
});

// The request's Flight output, kept by stage, is what the validation replays:
// no Server Component runs again (app-render.tsx `accumulatedChunks`).
describe("the dev staged render", () => {
  const encoder = new TextEncoder();
  const bytes = (text: string) => encoder.encode(text);
  const text = (chunks: readonly Uint8Array[]) =>
    chunks.map((chunk) => new TextDecoder().decode(chunk)).join("");

  it("keeps each chunk in the stage Flight wrote it in, and renders once", async () => {
    const staged = createDevStagedDocumentRender(false);
    let renders = 0;
    const response = await staged.render(() => {
      renders++;
      const store = workUnitAsyncStorage.getStore();
      const controller = store?.type === "request" ? store.stagedRendering : null;
      return new ReadableStream<Uint8Array>({
        async start(stream) {
          stream.enqueue(bytes("static;"));
          await controller?.waitForStage(RenderStage.ShellRuntime);
          stream.enqueue(bytes("runtime;"));
          await controller?.waitForStage(RenderStage.Dynamic);
          stream.enqueue(bytes("dynamic;"));
          stream.close();
        },
      });
    });
    expect(await new Response(response).text()).toBe("static;runtime;dynamic;");
    const chunks = await staged.chunks;
    expect(renders).toBe(1);
    expect(text(chunks![RenderStage.Static])).toBe("static;");
    expect(text(chunks![RenderStage.PrefetchRuntime])).toBe("static;runtime;");
    expect(text(chunks![RenderStage.Dynamic])).toBe("static;runtime;dynamic;");
  });

  it("gives no chunks for a render that failed", async () => {
    const staged = createDevStagedDocumentRender(false);
    const response = await staged.render(
      () =>
        new ReadableStream<Uint8Array>({
          start(stream) {
            stream.error(new Error("failed"));
          },
        }),
    );
    await response.cancel().catch(() => {});
    expect(await staged.chunks).toBeNull();
  });

  it("replays a stage's chunks, then the rest once released", async () => {
    const all = [bytes("a"), bytes("b"), bytes("c")];
    const replay = createStageReplayStream(all.slice(0, 1), all);
    const reader = replay.stream.getReader();
    expect(text([(await reader.read()).value!])).toBe("a");
    let settled = false;
    const next = reader.read().then((result) => {
      settled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The stream stays open: the HTML render waits on what later stages wrote.
    expect(settled).toBe(false);
    replay.release();
    expect(text([(await next).value!])).toBe("b");
    expect(text([(await reader.read()).value!])).toBe("c");
    expect((await reader.read()).done).toBe(true);
  });

  it("renders a stage's shell under a prerender work unit, from that stage's chunks", async () => {
    const chunks = createStageChunksAccumulator();
    for (const stage of Object.keys(chunks)) {
      chunks[Number(stage) as keyof typeof chunks].push(bytes("static"));
    }
    chunks[RenderStage.Dynamic].push(bytes("dynamic"));
    const seen: Array<{ type?: string; route?: string; partial: boolean }> = [];
    const render = await renderDevShellStage({
      stage: RenderStage.Static,
      chunks,
      route: ROUTE,
      async renderHtml(rscStream, isServerPartial) {
        seen.push({
          type: workUnitAsyncStorage.getStore()?.type,
          route: getWorkStoreRoute(),
          partial: isServerPartial,
        });
        await rscStream.cancel();
        return {
          htmlStream: new Response("<!DOCTYPE html><html></html>").body!,
          metadataReady: Promise.resolve(),
          capturedRscData: null,
          pprShellPrelude: { postponed: null, holes: [BODY_HOLE] },
        };
      },
    });
    expect(seen).toEqual([{ type: "prerender", route: ROUTE, partial: true }]);
    expect(render).toEqual({
      prelude: "full",
      holes: [BODY_HOLE],
      syncIOError: null,
      isServerPartial: true,
    });
  });
});

// Next.js's console-dim.external.tsx: a validation's own logs print dimmed.
describe("dimmed console output", () => {
  it("folds the arguments into one dimmed format string", () => {
    const args = dimmedConsoleArgs("count: %d", 3, { a: 1 });
    if (dim("x") === "x") {
      // No color support: printed as given.
      expect(args).toEqual(["count: %d", 3, { a: 1 }]);
      return;
    }
    expect(args).toEqual([
      dim("%ccount: %d %O\x1b[22m"),
      "color: color(from currentColor xyz x y z / 0.5);",
      3,
      { a: 1 },
    ]);
  });

  it("dims a log inside the validation, and not one outside it", async () => {
    const installedKey = Symbol.for("vinext.console-dim.installed");
    const globals = globalThis as unknown as Record<symbol, boolean | undefined>;
    const descriptor = Object.getOwnPropertyDescriptor(console, "log")!;
    const wasInstalled = globals[installedKey];
    // The patch wraps the console method it finds, so it wraps the spy.
    const log = vi.fn();
    Object.defineProperty(console, "log", { ...descriptor, value: log });
    globals[installedKey] = undefined;
    try {
      await runWithDimmedConsole(async () => {
        console.log("inside %s", "validation");
      });
      console.log("outside");
    } finally {
      Object.defineProperty(console, "log", descriptor);
      globals[installedKey] = wasInstalled;
    }
    expect(log.mock.calls).toEqual([dimmedConsoleArgs("inside %s", "validation"), ["outside"]]);
  });
});

describe("isAppPageRouteModulesAllowedToBlock", () => {
  it("lets the first segment from the root with `instant` decide", () => {
    expect(isAppPageRouteModulesAllowedToBlock({ layouts: [{}], page: {} })).toBe(false);
    expect(isAppPageRouteModulesAllowedToBlock({ layouts: [{}], page: { instant: false } })).toBe(
      true,
    );
    expect(
      isAppPageRouteModulesAllowedToBlock({ layouts: [{ instant: false }, {}], page: {} }),
    ).toBe(true);
    // A layout's requirement for a shell holds over the page's opt-out.
    expect(
      isAppPageRouteModulesAllowedToBlock({
        layouts: [{ instant: { prefetch: "static" } }],
        page: { instant: false },
      }),
    ).toBe(false);
  });

  it("lets a parallel slot at a layout's level allow blocking", () => {
    expect(
      isAppPageRouteModulesAllowedToBlock({
        layouts: [{}],
        page: {},
        slots: { modal: { page: { instant: false } } },
      }),
    ).toBe(true);
    expect(
      isAppPageRouteModulesAllowedToBlock({
        layouts: [{}],
        page: {},
        slots: { modal: { layout: { instant: true }, page: { instant: false } } },
      }),
    ).toBe(false);
  });
});

describe("the dev shell validation channel", () => {
  const sinkKey = Symbol.for("vinext.devShellValidationSink");
  const transportKey = Symbol.for("vinext.devShellValidationTransport");
  afterEach(() => {
    delete (globalThis as Record<symbol, unknown>)[sinkKey];
    delete (globalThis as Record<symbol, unknown>)[transportKey];
  });

  function createHot() {
    const sent: Array<[string, unknown]> = [];
    const listeners = new Map<string, (data: unknown, client: { send: typeof send }) => void>();
    const send = (event: string, payload?: unknown) => {
      sent.push([event, payload]);
    };
    return {
      sent,
      hot: {
        send,
        on(event: string, listener: (data: unknown, client: { send: typeof send }) => void) {
          listeners.set(event, listener);
        },
      },
      replay: (pathname: string) => {
        const replies: Array<[string, unknown]> = [];
        listeners.get(DEV_SHELL_VALIDATION_REPLAY_EVENT)?.(
          { pathname },
          {
            send: (event, payload) => {
              replies.push([event, payload]);
            },
          },
        );
        return replies;
      },
    };
  }

  it("sends a result to connected browsers and keeps it for one that connects later", () => {
    const { hot, sent, replay } = createHot();
    installDevShellValidationChannel(hot);
    const error = new Error("blocked");
    error.stack = `Error: blocked${STACK}`;
    reportDevShellValidationErrors(ROUTE, [error]);
    expect(sent).toHaveLength(1);
    const [event, payload] = sent[0] as [string, DevShellValidationPayload];
    expect(event).toBe(DEV_SHELL_VALIDATION_EVENT);
    expect(payload.pathname).toBe(ROUTE);
    expect(payload.errors).toEqual([{ message: "blocked", name: "Error", stack: error.stack }]);
    expect(replay(ROUTE)).toEqual([[DEV_SHELL_VALIDATION_EVENT, payload]]);
    expect(replay("/other")).toEqual([]);
  });

  it("forgets a path's result once a new validation of it starts or passes", () => {
    const { hot, replay } = createHot();
    installDevShellValidationChannel(hot);
    reportDevShellValidationErrors(ROUTE, [new Error("blocked")]);
    beginDevShellValidation(ROUTE);
    expect(replay(ROUTE)).toEqual([]);
    reportDevShellValidationErrors(ROUTE, [new Error("blocked")]);
    reportDevShellValidationErrors(ROUTE, []);
    expect(replay(ROUTE)).toEqual([]);
  });

  // workerd runs the RSC environment apart from the dev server, so a result
  // crosses its module runner's HMR channel to the server environment's.
  it("carries a result from an RSC environment without the sink to the dev server", () => {
    const fromRunner: Array<[string, unknown]> = [];
    setDevShellValidationTransport({
      send(event, payload) {
        fromRunner.push([event, payload]);
      },
    });
    beginDevShellValidation(ROUTE);
    reportDevShellValidationErrors(ROUTE, [new Error("blocked")]);
    expect(fromRunner.map(([event]) => event)).toEqual([
      DEV_SHELL_VALIDATION_SERVER_EVENT,
      DEV_SHELL_VALIDATION_SERVER_EVENT,
    ]);

    // The dev server's side: the environment channel relays into the sink.
    const environmentListeners: Array<(data: unknown) => void> = [];
    const { hot, sent, replay } = createHot();
    installDevShellValidationChannel(hot, [
      {
        on(event, listener) {
          if (event === DEV_SHELL_VALIDATION_SERVER_EVENT) environmentListeners.push(listener);
        },
      },
    ]);
    for (const [, message] of fromRunner) {
      for (const listener of environmentListeners) listener(message);
    }
    expect(sent).toHaveLength(1);
    const [event, payload] = sent[0] as [string, DevShellValidationPayload];
    expect(event).toBe(DEV_SHELL_VALIDATION_EVENT);
    expect(payload.pathname).toBe(ROUTE);
    expect(payload.errors.map((error) => error.message)).toEqual(["blocked"]);
    expect(replay(ROUTE)).toEqual([[DEV_SHELL_VALIDATION_EVENT, payload]]);

    // Malformed messages are dropped.
    for (const listener of environmentListeners) {
      listener({ type: "report", payload: { pathname: ROUTE } });
      listener(null);
    }
    expect(sent).toHaveLength(1);
  });

  it("delivers to the sink where it lives in the same runtime, not over the transport", () => {
    const fromRunner: unknown[] = [];
    setDevShellValidationTransport({ send: (event) => fromRunner.push(event) });
    const { hot, sent } = createHot();
    installDevShellValidationChannel(hot);
    reportDevShellValidationErrors(ROUTE, [new Error("blocked")]);
    expect(sent).toHaveLength(1);
    expect(fromRunner).toEqual([]);
  });

  it("does nothing where the dev server didn't install it", () => {
    expect(() => {
      beginDevShellValidation(ROUTE);
      reportDevShellValidationErrors(ROUTE, [new Error("blocked")]);
    }).not.toThrow();
  });
});

describe("acceptDevShellValidationPayload", () => {
  const payload: DevShellValidationPayload = {
    id: "1",
    pathname: ROUTE,
    errors: [{ message: "blocked", name: "Error", stack: `Error: blocked${STACK}` }],
  };

  it("reports a result for the page the browser shows once", () => {
    const reported = new Set<string>();
    expect(acceptDevShellValidationPayload(payload, ROUTE, reported)).toEqual(payload.errors);
    expect(acceptDevShellValidationPayload(payload, ROUTE, reported)).toBeNull();
  });

  it("ignores another page's result and a malformed one", () => {
    expect(acceptDevShellValidationPayload(payload, "/other", new Set())).toBeNull();
    expect(acceptDevShellValidationPayload({ pathname: ROUTE }, ROUTE, new Set())).toBeNull();
    expect(acceptDevShellValidationPayload(null, ROUTE, new Set())).toBeNull();
  });
});
