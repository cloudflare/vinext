import { describe, expect, it, vi } from "vite-plus/test";
import { after } from "../packages/vinext/src/shims/server.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";
import { collectPrerenderAfterTasks } from "../packages/vinext/src/server/prerender-after-tasks.js";
import { VINEXT_PRERENDER_RENDER_ERROR_DETAIL_HEADER } from "../packages/vinext/src/server/prerender-render-error.js";
import { VINEXT_PRERENDER_RENDER_ERROR_HEADER } from "../packages/vinext/src/server/headers.js";

// Like Next.js's export worker (test/e2e/app-dir/next-after-app-static/
// build-time-error), a build prerender waits for after() and fails the page
// when a task throws.
describe("collectPrerenderAfterTasks", () => {
  async function prerender(register: () => void): Promise<Response> {
    const requestContext = createRequestContext({});
    const tasks = collectPrerenderAfterTasks(requestContext);
    await runWithRequestContext(requestContext, async () => register());
    return tasks.finish(new Response("<p>page</p>"));
  }

  function withPrerenderEnv<T>(fn: () => Promise<T>): Promise<T> {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    return fn().finally(() => vi.unstubAllEnvs());
  }

  it("runs callback tasks before answering and keeps a page whose tasks succeed", async () => {
    let ran = false;
    const response = await prerender(() =>
      after(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        ran = true;
      }),
    );
    expect(ran).toBe(true);
    expect(response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBeNull();
    expect(await response.text()).toBe("<p>page</p>");
  });

  it("fails the page when a callback task throws", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await withPrerenderEnv(() =>
      prerender(() =>
        after(async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          throw new Error('My cool error thrown inside after on route "/callback"');
        }),
      ),
    );
    error.mockRestore();
    expect(response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe("1");
    expect(
      decodeURIComponent(response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_DETAIL_HEADER) ?? ""),
    ).toContain('My cool error thrown inside after on route "/callback"');
  });

  it("fails the page when a promise task rejects", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await withPrerenderEnv(() =>
      prerender(() => {
        const promise = (async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          throw new Error('My cool error thrown inside after on route "/promise"');
        })();
        after(promise);
      }),
    );
    error.mockRestore();
    expect(response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe("1");
    expect(
      decodeURIComponent(response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_DETAIL_HEADER) ?? ""),
    ).toContain('My cool error thrown inside after on route "/promise"');
  });
});
