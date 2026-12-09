import { describe, expect, it, vi } from "vite-plus/test";
import {
  createServerActionClientLoader,
  loadServerActionClientOrReload,
} from "../packages/vinext/src/server/app-browser-action-client-loader.js";

describe("loadServerActionClientOrReload", () => {
  it("returns the loaded module without reloading", async () => {
    const reload = vi.fn(() => true);
    const mod = { invokeClientServerAction: vi.fn() };
    await expect(loadServerActionClientOrReload(async () => mod as never, reload)).resolves.toBe(
      mod,
    );
    expect(reload).not.toHaveBeenCalled();
  });

  it("reloads the document when the stale chunk fails to load", async () => {
    const reload = vi.fn(() => true);
    const load = async () => {
      throw new TypeError("Failed to fetch dynamically imported module");
    };
    const client = await loadServerActionClientOrReload(load, reload);
    await expect((client.invokeClientServerAction as () => Promise<unknown>)()).resolves.toBe(
      undefined,
    );
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("rethrows the load error when the reload is suppressed by the loop guard", async () => {
    const error = new TypeError("Failed to fetch dynamically imported module");
    const reload = vi.fn(() => false);
    await expect(
      loadServerActionClientOrReload(async () => Promise.reject(error), reload),
    ).rejects.toBe(error);
  });
});

// #1487: Next.js's app-static "updateTag … from server action" clicks a
// fire-and-forget action and reloads at once. Next.js sends the action's
// request within the click's task (its reducer ships with the router), so the
// reload can't beat it. Loading the client chunk on the first call put a module
// fetch (a task) in between, and the reload unloaded the page first.
describe("createServerActionClientLoader", () => {
  const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  it("invokes a preloaded client within the caller's task", async () => {
    const mod = { invokeClientServerAction: vi.fn() };
    const loader = createServerActionClientLoader(async () => mod as never);
    await loader.preload();

    const sent: string[] = [];
    // The page reloads in the next task, as Playwright's click-then-reload does.
    const reload = nextTask().then(() => sent.push("reload"));
    void loader.run(
      async () => {
        sent.push("request");
      },
      () => true,
    );
    await reload;

    expect(sent).toEqual(["request", "reload"]);
  });

  it("loads the chunk once, even when an action starts before the preload finishes", async () => {
    const mod = { invokeClientServerAction: vi.fn() };
    let finishLoad!: () => void;
    const load = vi.fn(
      () =>
        new Promise<never>((resolve) => {
          finishLoad = () => resolve(mod as never);
        }),
    );
    const loader = createServerActionClientLoader(load);
    const preloaded = loader.preload();
    const result = loader.run(
      async (client) => client,
      () => true,
    );
    finishLoad();
    await preloaded;
    await expect(result).resolves.toBe(mod);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("leaves a failed preload to the first action, which reloads the document", async () => {
    const load = vi.fn(async () => {
      throw new TypeError("Failed to fetch dynamically imported module");
    });
    const loader = createServerActionClientLoader(load);
    await expect(loader.preload()).resolves.toBeUndefined();

    const reload = vi.fn(() => true);
    // The reload's stand-in client resolves the action with no result.
    const invoke = (client: { invokeClientServerAction: (...args: never[]) => Promise<unknown> }) =>
      client.invokeClientServerAction();
    await expect(loader.run(invoke as never, reload)).resolves.toBeUndefined();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
