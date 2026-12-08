import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createElement, Fragment, isValidElement, type ReactElement } from "react";
import { renderToReadableStream } from "react-dom/server.edge";
import { describe, expect, it } from "vite-plus/test";
import { isPromiseLike } from "../packages/vinext/src/utils/promise.js";
import {
  createAppRenderDependency,
  invokeAppComponent,
  invokeAppComponentMappingErrors,
  renderAfterAppDependencies,
  renderAppComponentWithDependencyBarrier,
} from "../packages/vinext/src/server/app-render-dependency.js";

const execFileAsync = promisify(execFile);

async function readStream(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    text += decoder.decode(value, { stream: true });
  }

  return text + decoder.decode();
}

/** How `result` settled, read as React's Flight server reads a thenable. */
async function readThenableOutcome(
  result: unknown,
): Promise<{ reason?: unknown; status?: unknown }> {
  if (!isPromiseLike(result)) throw new Error("expected a thenable");
  await Promise.resolve(result).then(
    () => {},
    () => {},
  );
  const { reason, status } = result as { reason?: unknown; status?: unknown };
  return { reason, status };
}

async function renderHtml(element: React.ReactNode): Promise<string> {
  const stream = await renderToReadableStream(element, {
    onError(error: unknown) {
      throw error instanceof Error ? error : new Error(String(error));
    },
  });
  await stream.allReady;
  return readStream(stream);
}

describe("app render dependency helpers", () => {
  it("documents that React can render a sync sibling before an async sibling completes", async () => {
    let activeLocale = "en";

    async function LocaleLayout() {
      await Promise.resolve();
      activeLocale = "de";
      return createElement("div", null, "layout");
    }

    function LocalePage() {
      return createElement("p", null, `page:${activeLocale}`);
    }

    const body = await renderHtml(
      createElement("div", null, createElement(LocaleLayout), createElement(LocalePage)),
    );

    expect(body).toContain("page:en");
  });

  it("waits to serialize dependent entries until the barrier entry has rendered", async () => {
    let activeLocale = "en";
    const layoutDependency = createAppRenderDependency();

    async function LocaleLayout() {
      await Promise.resolve();
      activeLocale = "de";
      return createElement("div", null, "layout");
    }

    function LocalePage() {
      return createElement("p", null, `page:${activeLocale}`);
    }

    const body = await renderHtml(
      createElement(
        "div",
        null,
        renderAppComponentWithDependencyBarrier(LocaleLayout, {}, layoutDependency),
        renderAfterAppDependencies(createElement(LocalePage), [layoutDependency]),
      ),
    );

    expect(body).toContain("page:de");
    expect(body).not.toContain("page:en");
  });

  // From cloudflare/vinext#4205 (@james-elicx): the mirrored loading shell's
  // slot entry is read through this barrier.
  it("keeps the entry behind its barrier out of the barrier's props", () => {
    // Development Flight serializes a server component's props as debug info
    // before rendering it, which would render the entry before its
    // dependencies release.
    const barrier = renderAfterAppDependencies(createElement("p", null, "page"), [
      createAppRenderDependency(),
    ]);
    if (!isValidElement(barrier)) throw new Error("Expected a barrier element");
    expect(barrier.props).toEqual({});
  });

  it("releases a dependency after an async component produces its Flight result", async () => {
    // Run the real helper through React Flight in a react-server subprocess.
    // React DOM schedules the old fragment-sibling barrier differently and did
    // not expose the production ordering regression.
    const script = String.raw`
      import React from "react";
      import { createServer } from "vite";
      import { renderToReadableStream } from "./node_modules/@vitejs/plugin-rsc/dist/vendor/react-server-dom/server.edge.js";

      const vite = await createServer({
        appType: "custom",
        configFile: false,
        logLevel: "silent",
        mode: "production",
        server: { middlewareMode: true },
      });

      try {
        const {
          createAppRenderDependency,
          renderAppComponentWithDependencyBarrier,
        } = await vite.ssrLoadModule(
          "/packages/vinext/src/server/app-render-dependency.tsx",
        );
        const events = [];

        function createLayout(name) {
          return async function Layout() {
            events.push(name + ":layout:start");
            await new Promise((resolve) => setTimeout(resolve, 25));
            events.push(name + ":layout:end");
            return React.createElement("section", null, name + " layout");
          };
        }

        const forwardRefLayout = createLayout("forwardRef");
        const layouts = {
          plain: createLayout("plain"),
          memo: React.memo(createLayout("memo")),
          lazy: React.lazy(async () => ({ default: createLayout("lazy") })),
          forwardRef: React.forwardRef((props, ref) => {
            events.push("forwardRef:ref:" + String(ref));
            return forwardRefLayout(props);
          }),
        };
        const model = {};

        for (const [name, Layout] of Object.entries(layouts)) {
          const dependency = createAppRenderDependency();
          model[name + ":layout"] = renderAppComponentWithDependencyBarrier(
            Layout,
            {},
            dependency,
          );
          model[name + ":page"] = React.createElement(async function Page() {
            await dependency.promise;
            events.push(name + ":page");
            return React.createElement("p", null, name + " page");
          });
        }

        const stream = renderToReadableStream(model, null, {
          onError: () => "digest",
        });
        const reader = stream.getReader();
        while (!(await reader.read()).done) {}
        process.stdout.write(JSON.stringify(events));
      } finally {
        await vite.close();
      }
    `;

    const { stdout } = await execFileAsync(
      process.execPath,
      ["--conditions", "react-server", "--input-type=module", "-e", script],
      {
        cwd: process.cwd(),
        env: { ...process.env, NODE_ENV: "production" },
        timeout: 10_000,
      },
    );

    const events = JSON.parse(stdout) as string[];
    for (const name of ["plain", "memo", "lazy", "forwardRef"]) {
      expect(events.indexOf(`${name}:layout:start`)).toBeLessThan(
        events.indexOf(`${name}:layout:end`),
      );
      expect(events.indexOf(`${name}:layout:end`)).toBeLessThan(events.indexOf(`${name}:page`));
    }
    expect(events).toContain("forwardRef:ref:undefined");
    expect(events).not.toContain("forwardRef:ref:null");
  });

  it("invokes a CSS-wrapped component without passing its props to an element", async () => {
    const props = { params: Promise.resolve({}), searchParams: Promise.resolve({}) };
    let receivedProps: unknown;
    function Page(pageProps: Record<string, unknown>) {
      receivedProps = pageProps;
      return createElement("p", null, "page");
    }
    // The shape of @vitejs/plugin-rsc's `__vite_rsc_wrap_css__` wrapper.
    function CssWrapper(wrapperProps: Record<string, unknown>) {
      return createElement(
        Fragment,
        null,
        createElement("link", { rel: "stylesheet", href: "/page.css" }),
        createElement(Page, wrapperProps),
      );
    }

    const result = invokeAppComponent(CssWrapper, props);
    if (!isValidElement<{ children: [unknown, ReactElement] }>(result)) {
      throw new Error("expected an element");
    }
    const inner = result.props.children[1];
    // React's dev build serializes an element's props as debug info, which
    // would call `then` on params and searchParams.
    expect(inner.props).toEqual({});
    expect(inner.type).toHaveProperty("displayName", "Page");

    const body = await renderHtml(result);
    expect(body).toContain('href="/page.css"');
    expect(body).toContain("<p>page</p>");
    expect(receivedProps).toEqual(props);
  });

  it("invokes a CSS-wrapped component that has defaultProps with them applied", async () => {
    const props = { params: Promise.resolve({}), theme: undefined };
    let receivedProps: unknown;
    function Page(pageProps: Record<string, unknown>) {
      receivedProps = pageProps;
      return null;
    }
    Page.defaultProps = { theme: "dark", size: "small" };
    function CssWrapper(wrapperProps: Record<string, unknown>) {
      return createElement(Fragment, null, "css", createElement(Page, wrapperProps));
    }

    const result = invokeAppComponent(CssWrapper, props);
    if (!isValidElement<{ children: [unknown, ReactElement] }>(result)) {
      throw new Error("expected an element");
    }
    const inner = result.props.children[1];
    expect(inner.props).toEqual({});
    await renderHtml(result);
    expect(receivedProps).toEqual({ params: props.params, theme: "dark", size: "small" });
  });

  it("unwraps a CSS-wrapped component whose defaultProps have a getter", async () => {
    const props = { params: Promise.resolve({}) };
    let receivedTheme: unknown;
    function Page(pageProps: Record<string, unknown>) {
      receivedTheme = pageProps.theme;
      return null;
    }
    Page.defaultProps = {
      get theme() {
        return { mode: "dark" };
      },
    };
    function CssWrapper(wrapperProps: Record<string, unknown>) {
      return createElement(Fragment, null, "css", createElement(Page, wrapperProps));
    }

    const result = invokeAppComponent(CssWrapper, props);
    if (!isValidElement<{ children: [unknown, ReactElement] }>(result)) {
      throw new Error("expected an element");
    }
    expect(result.props.children[1].props).toEqual({});
    await renderHtml(result);
    expect(receivedTheme).toEqual({ mode: "dark" });
  });

  it("maps the errors a CSS-wrapped component's inner component throws or rejects with", async () => {
    const thrown = new Error("thrown");
    const rejected = new Error("rejected");
    const mapError = (error: unknown) => ({ mapped: error });
    function SyncPage(): never {
      throw thrown;
    }
    async function AsyncPage(): Promise<never> {
      throw rejected;
    }
    const wrapCss = (Page: (props: Record<string, unknown>) => unknown) =>
      function CssWrapper(wrapperProps: Record<string, unknown>) {
        return createElement(
          Fragment,
          null,
          "css",
          createElement(Page as (props: Record<string, unknown>) => null, wrapperProps),
        );
      };
    const invokeInner = (Page: (props: Record<string, unknown>) => unknown) => {
      const result = invokeAppComponentMappingErrors(wrapCss(Page), {}, mapError);
      if (!isValidElement<{ children: [unknown, ReactElement] }>(result)) {
        throw new Error("expected an element");
      }
      const Inner = result.props.children[1].type as () => unknown;
      return Inner();
    };

    expect(() => invokeInner(SyncPage)).toThrow(
      expect.objectContaining({ mapped: thrown }) as unknown as Error,
    );
    expect(await readThenableOutcome(invokeInner(AsyncPage))).toEqual({
      reason: { mapped: rejected },
      status: "rejected",
    });
  });

  it("reports once how a component rendered, including a CSS-wrapped one's inner component", async () => {
    const mapError = (error: unknown) => ({ mapped: error });
    const settle = () => {
      const calls: unknown[] = [];
      return { calls, onSettled: (failure?: { error: unknown }) => calls.push(failure) };
    };

    const sync = settle();
    void invokeAppComponentMappingErrors(() => createElement("p"), {}, mapError, sync.onSettled);
    expect(sync.calls).toEqual([undefined]);

    const rejected = new Error("rejected");
    const async = settle();
    expect(
      await readThenableOutcome(
        invokeAppComponentMappingErrors(
          async () => {
            throw rejected;
          },
          {},
          mapError,
          async.onSettled,
        ),
      ),
    ).toEqual({ reason: { mapped: rejected }, status: "rejected" });
    expect(async.calls).toEqual([{ error: { mapped: rejected } }]);

    // A suspension isn't an end: React renders the component again.
    const suspended = settle();
    const thenable = Promise.resolve();
    expect(() =>
      invokeAppComponentMappingErrors(
        () => {
          throw thenable;
        },
        {},
        mapError,
        suspended.onSettled,
      ),
    ).toThrow();
    expect(suspended.calls).toEqual([]);

    // A CSS-wrapped export returns before its inner component renders.
    const thrown = new Error("thrown");
    function Inner(): never {
      throw thrown;
    }
    function CssWrapper(wrapperProps: Record<string, unknown>) {
      return createElement(Fragment, null, "css", createElement(Inner, wrapperProps));
    }
    const wrapped = settle();
    const result = invokeAppComponentMappingErrors(CssWrapper, {}, mapError, wrapped.onSettled);
    expect(wrapped.calls).toEqual([]);
    if (!isValidElement<{ children: [unknown, ReactElement] }>(result)) {
      throw new Error("expected an element");
    }
    expect(() => (result.props.children[1].type as () => unknown)()).toThrow();
    expect(wrapped.calls).toEqual([{ error: { mapped: thrown } }]);
  });

  it("hands React a component's own promise, through a dependency barrier too", async () => {
    const mapError = (error: unknown) => ({ mapped: error });
    const resolved = Promise.resolve(createElement("p"));
    expect(invokeAppComponentMappingErrors(() => resolved, {}, mapError)).toBe(resolved);
    expect(await readThenableOutcome(resolved)).toEqual({ status: "fulfilled" });

    // One that something already tracks is mapped on a new promise.
    const rejected = new Error("rejected");
    const tracked = Object.assign(Promise.reject(rejected), { status: "pending" });
    const mapped = invokeAppComponentMappingErrors(() => tracked, {}, mapError);
    expect(mapped).not.toBe(tracked);
    await expect(mapped).rejects.toEqual({ mapped: rejected });

    const dependency = createAppRenderDependency();
    const failing = Promise.reject(rejected);
    const barrier = renderAppComponentWithDependencyBarrier(
      () => failing,
      {},
      dependency,
      mapError,
    );
    if (!isValidElement(barrier)) throw new Error("expected an element");
    const Barrier = barrier.type as () => unknown;
    expect(Barrier()).toBe(failing);
    expect(await readThenableOutcome(failing)).toEqual({
      reason: { mapped: rejected },
      status: "rejected",
    });
    // The barrier released its dependents.
    await dependency.promise;
  });

  it("keeps a keyed element in the fragment as rendered", () => {
    const props = { params: Promise.resolve({}) };
    function Child(_props: Record<string, unknown>) {
      return null;
    }
    function Layout(layoutProps: Record<string, unknown>) {
      return createElement(
        Fragment,
        null,
        "css",
        createElement(Child, { ...layoutProps, key: "route-a" }),
      );
    }

    const result = invokeAppComponent(Layout, props);
    if (!isValidElement<{ children: [unknown, ReactElement] }>(result)) {
      throw new Error("expected an element");
    }
    expect(result.props.children[1].type).toBe(Child);
    expect(result.props.children[1].key).toBe("route-a");
  });

  it("keeps a fragment whose element gets other props as rendered", () => {
    const props = { params: Promise.resolve({}) };
    function Child(_props: Record<string, unknown>) {
      return null;
    }
    function Layout() {
      return createElement(
        Fragment,
        null,
        "css",
        createElement(Child, { params: props.params, x: 1 }),
      );
    }

    const result = invokeAppComponent(Layout, props);
    if (!isValidElement<{ children: [unknown, ReactElement] }>(result)) {
      throw new Error("expected an element");
    }
    expect(result.props.children[1].type).toBe(Child);
  });
});
