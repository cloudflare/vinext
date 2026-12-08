import { describe, expect, it, vi } from "vite-plus/test";
import { createAppBrowserNavigationController } from "../packages/vinext/src/server/app-browser-navigation-controller.js";
import type { AppRouterState } from "../packages/vinext/src/server/app-browser-state.js";

// Regression: cloudflare/vinext#3543. BrowserRoot writes the router-state ref
// while it renders, so an approved navigation whose transition rendered but
// suspended on its streaming body leaves its uncommitted state in the ref. A
// navigation that supersedes it aborts that stream, and must build on the
// state React committed, not on the aborted one. Next.js discards the
// superseded action and keeps building on the last applied state
// (packages/next/src/client/components/app-router-instance.ts).

function createState(routeId: string, renderId: number): AppRouterState {
  // The controller only stores and returns these; their contents don't matter.
  return { renderId, routeId } as unknown as AppRouterState;
}

function attach(rendered: AppRouterState, committed: AppRouterState) {
  const controller = createAppBrowserNavigationController();
  const stateRef = { current: rendered };
  const committedStateRef = { current: committed };
  controller.attachBrowserRouterState(vi.fn(), stateRef, committedStateRef);
  return { committedStateRef, controller, stateRef };
}

describe("app browser navigation base after a superseded render", () => {
  it("builds a superseding navigation on the committed state, not an uncommitted render", () => {
    const committed = createState("route:/a", 1);
    const uncommitted = createState("route:/b", 2);
    const { controller } = attach(uncommitted, committed);

    // Before anything supersedes it, the rendered state is the base, so a
    // second commit of the same navigation (or a child layout effect) sees it.
    expect(controller.getBrowserRouterState()).toBe(uncommitted);

    controller.beginNavigation();

    expect(controller.getBrowserRouterState()).toBe(committed);
  });

  it("keeps the rendered state when React already committed it", () => {
    const committed = createState("route:/b", 2);
    const { controller } = attach(committed, committed);

    controller.beginNavigation();

    expect(controller.getBrowserRouterState()).toBe(committed);
  });

  it("reads a later commit of the superseded render once BrowserRoot republishes it", () => {
    const committed = createState("route:/a", 1);
    const uncommitted = createState("route:/b", 2);
    const { committedStateRef, controller, stateRef } = attach(uncommitted, committed);

    controller.beginNavigation();
    // React can still commit the superseded render before the next update
    // lands; BrowserRoot's insertion effect then republishes it to both refs.
    stateRef.current = uncommitted;
    committedStateRef.current = uncommitted;

    expect(controller.getBrowserRouterState()).toBe(uncommitted);
  });
});
