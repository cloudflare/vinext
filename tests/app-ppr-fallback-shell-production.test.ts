import { afterEach, describe, expect, it, vi } from "vitest";
import type { CachedAppPageValue } from "../packages/vinext/src/shims/cache-handler.js";

const renderShell = vi.hoisted(() => vi.fn<() => Promise<Response>>());

// The shell render is the page's own, which these tests replace with the
// response it sends: the shell's HTML up to its holes, and their state.
vi.mock("../packages/vinext/src/server/app-page-dispatch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../packages/vinext/src/server/app-page-dispatch.js")>()),
  renderAppPageFallbackShell: renderShell,
}));

const { produceAppPprFallbackShell } =
  await import("../packages/vinext/src/server/app-ppr-fallback-shell-production.js");
const { formatAppPprShellState, isAppPprDynamicFallbackShellHtml, parseAppPprShellState } =
  await import("../packages/vinext/src/server/app-ppr-fallback-shell.js");

type ProduceOptions = Parameters<typeof produceAppPprFallbackShell>[0];

const SHELL_STATE = formatAppPprShellState({
  prelude: true,
  postponed: { replayNodes: [] },
  resumeDataCache: null,
  generated: null,
});

function shellResponse(status: number, prelude = true): Response {
  const html = prelude
    ? "<!DOCTYPE html><html><body>not found shell</body></html>"
    : "<html><body>not found</body></html>";
  return new Response(`${html}<!--vinext-ppr-shell-state:${SHELL_STATE}-->`, {
    status,
    headers: {
      "cache-control": "s-maxage=60, stale-while-revalidate",
      "content-type": "text/html",
    },
  });
}

function createOptions() {
  const isrSetFallbackShell = vi.fn(async () => {});
  const options = {
    cleanPathname: "/live/1",
    isrDebug: vi.fn(),
    isrGet: vi.fn(async () => null),
    isrGetFallbackShell: vi.fn(async () => null),
    isrRscKey: (pathname: string) => `rsc:${pathname}`,
    isrSetFallbackShell,
    route: { params: ["id"], pattern: "/live/:id", rootParamNames: [] },
  } as unknown as ProduceOptions;
  return { isrSetFallbackShell, options };
}

const OWN_SHELL = { fallbackParamNames: [], params: { id: "1" }, pathname: "/live/1" };

afterEach(() => {
  renderShell.mockReset();
});

describe("produceAppPprFallbackShell — a path's error shell", () => {
  // Like Next.js storing a notFound() page's error prelude with its postponed
  // state (app-render.tsx), as the build seeds it, so its regeneration at
  // runtime keeps it instead of dropping it.
  it.each([404, 403, 401])("stores a path's own %i shell with its status", async (status) => {
    renderShell.mockResolvedValue(shellResponse(status));
    const { isrSetFallbackShell, options } = createOptions();

    const entry = await produceAppPprFallbackShell(options, OWN_SHELL, "html:/live/1", 60, true);

    expect(isrSetFallbackShell).toHaveBeenCalledTimes(1);
    const [key, value] = isrSetFallbackShell.mock.calls[0] as unknown as [
      string,
      CachedAppPageValue,
    ];
    expect(key).toBe("html:/live/1");
    expect(value.status).toBe(status);
    expect(isAppPprDynamicFallbackShellHtml(value.html)).toBe(true);
    expect(value.html).toContain("not found shell");
    expect(parseAppPprShellState(value.postponed)).toMatchObject({
      prelude: true,
      postponed: { replayNodes: [] },
    });
    expect((entry?.value.value as CachedAppPageValue | undefined)?.status).toBe(status);
  });

  it("stores a path's own 200 shell without a status", async () => {
    renderShell.mockResolvedValue(shellResponse(200));
    const { isrSetFallbackShell, options } = createOptions();

    await produceAppPprFallbackShell(options, OWN_SHELL, "html:/live/1", 60, true);

    const [, value] = isrSetFallbackShell.mock.calls[0] as unknown as [string, CachedAppPageValue];
    expect(value.status).toBeUndefined();
  });

  it.each([
    { name: "an error shell without a prelude", status: 404, prelude: false },
    { name: "a failed render", status: 500, prelude: true },
  ])("stores nothing for $name", async ({ status, prelude }) => {
    renderShell.mockResolvedValue(shellResponse(status, prelude));
    const { isrSetFallbackShell, options } = createOptions();

    const entry = await produceAppPprFallbackShell(options, OWN_SHELL, "html:/live/1", 60, true);

    expect(entry).toBeNull();
    expect(isrSetFallbackShell).not.toHaveBeenCalled();
  });
});
