import { describe, expect, it, vi } from "vite-plus/test";
import {
  _getResumeDataCacheSeed,
  _runWithCacheState,
} from "../packages/vinext/src/shims/cache-request-state.js";
import { seedActionRerenderFromOwnShell } from "../packages/vinext/src/server/app-page-ppr-runtime.js";
import { formatAppPprShellState } from "../packages/vinext/src/server/app-ppr-fallback-shell.js";
import type { ISRCacheEntry } from "../packages/vinext/src/server/isr-cache.js";

// Next.js resumes a Server Action's re-render from the page's stored
// postponed state, so "use cache" values the action didn't invalidate stay the
// ones the shell was built with (build/templates/app-page-runtime.ts,
// `isPossibleServerAction`; test/e2e/app-dir/resume-data-cache
// "should use RDC for server action re-renders").

const SHELL_MARKER = "<!--vinext-ppr-dynamic-fallback-shell-->";
const resumeDataCache = JSON.stringify({
  cache: {
    "cached-random": {
      body: "",
      cacheControl: { revalidate: 900, expire: 4294967294, stale: 300 },
      tags: ["server-action-test"],
      timestamp: 1,
    },
  },
  fetch: {},
});

function shellEntry(html: string, overrides: Partial<ISRCacheEntry> = {}): ISRCacheEntry {
  return {
    isStale: false,
    value: {
      lastModified: 1,
      value: {
        kind: "APP_PAGE",
        html,
        rscData: undefined,
        headers: undefined,
        postponed: formatAppPprShellState({
          prelude: true,
          postponed: null,
          resumeDataCache,
          generated: null,
        }),
        status: 200,
      },
    },
    ...overrides,
  } as ISRCacheEntry;
}

function seedOptions(cached: ISRCacheEntry | null) {
  const isrGet = vi.fn(async () => cached);
  return {
    isrGet,
    options: {
      cleanPathname: "/server-action",
      isrGet,
      isrHtmlKey: (pathname: string) => `html:${pathname}`,
      isrRscKey: (pathname: string) => `rsc:${pathname}`,
      params: {},
      route: { params: [], pattern: "/server-action" },
    } as unknown as Parameters<typeof seedActionRerenderFromOwnShell>[0],
  };
}

describe("seedActionRerenderFromOwnShell", () => {
  it("seeds the re-render with the values the path's own shell was built with", async () => {
    const { isrGet, options } = seedOptions(shellEntry(`<html></html>${SHELL_MARKER}`));
    const seed = await _runWithCacheState(async () => {
      await seedActionRerenderFromOwnShell(options);
      return _getResumeDataCacheSeed();
    });
    expect(isrGet).toHaveBeenCalledWith("html:/server-action");
    expect(seed?.cache.get("cached-random")?.tags).toEqual(["server-action-test"]);
  });

  it("seeds nothing from a stored page, an expired shell, or a miss", async () => {
    for (const cached of [
      shellEntry("<html></html>"),
      shellEntry(`<html></html>${SHELL_MARKER}`, { isExpired: true }),
      null,
    ]) {
      const { options } = seedOptions(cached);
      const seed = await _runWithCacheState(async () => {
        await seedActionRerenderFromOwnShell(options);
        return _getResumeDataCacheSeed();
      });
      expect(seed).toBeNull();
    }
  });
});
