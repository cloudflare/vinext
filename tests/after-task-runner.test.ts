/**
 * executeAfterWithin bounds a build prerender's after() wait by
 * staticPageGenerationTimeout, except with a debugger attached, as Next.js'
 * exportPageWithRetry does (export/worker.ts checks NODE_OPTIONS for
 * `--inspect`, which also matches `--inspect-brk`).
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/export/worker.ts
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  AfterWorkTimeoutError,
  executeAfterWithin,
  type AfterTaskRunner,
} from "../packages/vinext/src/server/after-task-runner.js";

function slowRunner(ms: number): AfterTaskRunner & { cancelled: boolean } {
  const runner = {
    cancelled: false,
    executeAfter: () => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    cancel() {
      runner.cancelled = true;
    },
  };
  return runner;
}

describe("executeAfterWithin", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects with the timeout error and cancels the runner once the time runs out", async () => {
    vi.stubEnv("NODE_OPTIONS", "");
    const runner = slowRunner(200);
    await expect(executeAfterWithin(runner, 0.01, "/page")).rejects.toThrow(
      new AfterWorkTimeoutError("/page", 0.01),
    );
    expect(runner.cancelled).toBe(true);
  });

  for (const flag of ["--inspect", "--inspect-brk=9229"]) {
    it(`waits with no time limit when NODE_OPTIONS has ${flag}`, async () => {
      vi.stubEnv("NODE_OPTIONS", `--max-old-space-size=4096 ${flag}`);
      const runner = slowRunner(50);
      await expect(executeAfterWithin(runner, 0.01, "/page")).resolves.toBeUndefined();
      expect(runner.cancelled).toBe(false);
    });
  }
});
