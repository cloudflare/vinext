import { describe, expect, it, vi } from "vite-plus/test";
import { loadServerActionClientOrReload } from "../packages/vinext/src/server/app-browser-action-client-loader.js";

describe("loadServerActionClientOrReload", () => {
  it("returns the loaded module without reloading", async () => {
    const reload = vi.fn();
    const mod = { invokeClientServerAction: vi.fn() };
    await expect(loadServerActionClientOrReload(async () => mod as never, reload)).resolves.toBe(
      mod,
    );
    expect(reload).not.toHaveBeenCalled();
  });

  it("reloads the document and rejects when the stale chunk fails to load", async () => {
    const reload = vi.fn();
    const error = new TypeError("Failed to fetch dynamically imported module");
    await expect(
      loadServerActionClientOrReload(async () => Promise.reject(error), reload),
    ).rejects.toBe(error);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
