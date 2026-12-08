/**
 * Dev's static shell validation of a Cache Components page, and how its
 * errors reach the browser's overlay.
 *
 * Ported from Next.js 16.4.6: server/app-render/app-render.tsx
 * (validateStaticShell :7101-7180, validateStaticShellAtStage :7378-7381),
 * server/app-render/dynamic-rendering-validation.ts (addErrorContext
 * :790-809, getStaticShellDisallowedDynamicReasons :992-1044) and
 * server/app-render/instant-validation/instant-config.tsx (isPageAllowedToBlock
 * :80-110); test/e2e/app-dir/instant-validation-static-shells.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { RenderStage } from "../packages/vinext/src/shims/internal/staged-rendering.js";
import {
  getDevShellDisallowedReasons,
  isAppPageRouteModulesAllowedToBlock,
  supersedeDevShellValidation,
  validateDevStaticShell,
  type DevShellValidationRender,
} from "../packages/vinext/src/server/app-page-dev-shell-validation.js";
import {
  DEV_SHELL_VALIDATION_EVENT,
  DEV_SHELL_VALIDATION_REPLAY_EVENT,
  beginDevShellValidation,
  installDevShellValidationChannel,
  reportDevShellValidationErrors,
  type DevShellValidationPayload,
} from "../packages/vinext/src/server/dev-shell-validation-channel.js";
import { acceptDevShellValidationPayload } from "../packages/vinext/src/client/dev-error-overlay.js";

const ROUTE = "/blocking-page-below-static";
const STACK = "\n    at Page (app/blocking-page-below-static/page.tsx:6:19)\n    at body (<anonymous>)";

const emptyShell = (overrides: Partial<DevShellValidationRender> = {}): DevShellValidationRender => ({
  failed: false,
  hasPrelude: false,
  suspenseAboveBody: false,
  blockingHoleStacks: [STACK],
  ...overrides,
});
const fullShell = emptyShell({ hasPrelude: true, blockingHoleStacks: [] });

describe("getDevShellDisallowedReasons", () => {
  it("reports a hole at PrefetchRuntime as uncached data, at the component that left it", () => {
    const [error, ...rest] = getDevShellDisallowedReasons(
      ROUTE,
      RenderStage.PrefetchRuntime,
      emptyShell(),
      false,
    );
    expect(rest).toEqual([]);
    expect(error.message).toMatch(
      /^Route "\/blocking-page-below-static": Next\.js encountered uncached data during prerendering\./,
    );
    expect(error.stack).toBe(`Error: ${error.message}${STACK}`);
  });

  it("reports a hole only at Static as runtime data", () => {
    const [error] = getDevShellDisallowedReasons(ROUTE, RenderStage.Static, emptyShell(), false);
    expect(error.message).toMatch(
      /^Route "\/blocking-page-below-static": Next\.js encountered runtime data during prerendering\./,
    );
  });

  it("reports each blocking hole", () => {
    const other = "\n    at Other (app/other.tsx:1:1)";
    const errors = getDevShellDisallowedReasons(
      ROUTE,
      RenderStage.Static,
      emptyShell({ blockingHoleStacks: [STACK, other] }),
      false,
    );
    expect(errors.map((error) => error.stack?.endsWith(other))).toEqual([false, true]);
  });

  it("passes a shell with a prelude, one allowed to be empty, and one that failed", () => {
    expect(getDevShellDisallowedReasons(ROUTE, RenderStage.Static, fullShell, false)).toEqual([]);
    expect(getDevShellDisallowedReasons(ROUTE, RenderStage.Static, emptyShell(), true)).toEqual([]);
    expect(
      getDevShellDisallowedReasons(
        ROUTE,
        RenderStage.Static,
        emptyShell({ suspenseAboveBody: true }),
        false,
      ),
    ).toEqual([]);
    expect(
      getDevShellDisallowedReasons(ROUTE, RenderStage.Static, emptyShell({ failed: true }), false),
    ).toEqual([]);
  });

  it("reports Next.js's invariant for an empty shell without a blocking hole", () => {
    const [error] = getDevShellDisallowedReasons(
      ROUTE,
      RenderStage.Static,
      emptyShell({ blockingHoleStacks: [] }),
      false,
    );
    expect(error.name).toBe("InvariantError");
    expect(error.message).toContain(
      `Route "${ROUTE}" did not produce a static shell and Next.js was unable to determine a reason.`,
    );
  });
});

describe("validateDevStaticShell", () => {
  it("stops at PrefetchRuntime, which renders with the request's data", async () => {
    const calls: Array<[boolean, RenderStage]> = [];
    const errors = await validateDevStaticShell({
      route: ROUTE,
      allowEmptyStaticShell: false,
      renderShell: async (withRequestData, stage) => {
        calls.push([withRequestData, stage]);
        return emptyShell();
      },
    });
    expect(calls).toEqual([[true, RenderStage.PrefetchRuntime]]);
    expect(errors[0].message).toContain("encountered uncached data");
  });

  it("validates Static, without the request's data, once PrefetchRuntime passes", async () => {
    const calls: Array<[boolean, RenderStage]> = [];
    const errors = await validateDevStaticShell({
      route: ROUTE,
      allowEmptyStaticShell: false,
      renderShell: async (withRequestData, stage) => {
        calls.push([withRequestData, stage]);
        return stage === RenderStage.PrefetchRuntime ? fullShell : emptyShell();
      },
    });
    expect(calls).toEqual([
      [true, RenderStage.PrefetchRuntime],
      [false, RenderStage.Static],
    ]);
    expect(errors[0].message).toContain("encountered runtime data");
  });

  it("passes a page whose shells have preludes", async () => {
    expect(
      await validateDevStaticShell({
        route: ROUTE,
        allowEmptyStaticShell: false,
        renderShell: async () => fullShell,
      }),
    ).toEqual([]);
  });

  it("renders nothing for a page allowed to block, or a superseded validation", async () => {
    let renders = 0;
    const renderShell = async () => {
      renders++;
      return emptyShell();
    };
    expect(
      await validateDevStaticShell({ route: ROUTE, allowEmptyStaticShell: true, renderShell }),
    ).toEqual([]);
    const first = supersedeDevShellValidation(ROUTE);
    const second = supersedeDevShellValidation(ROUTE);
    expect(first.signal.aborted).toBe(true);
    expect(
      await validateDevStaticShell({
        route: ROUTE,
        allowEmptyStaticShell: false,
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
  afterEach(() => {
    delete (globalThis as Record<symbol, unknown>)[sinkKey];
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
      replay(pathname: string) {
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
