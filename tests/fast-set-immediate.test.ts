import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "vite-plus/test";
import {
  installFastSetImmediate,
  unpatchedSetImmediate,
} from "../packages/vinext/src/shims/internal/fast-set-immediate.js";
import { runInSequentialTasksWithMode } from "../packages/vinext/src/shims/internal/sequential-tasks.js";

describe("fast setImmediate in sequential tasks (Node)", () => {
  it("installs on Node and keeps the native setImmediate reachable", () => {
    expect(installFastSetImmediate()).toBe(true);
    expect(unpatchedSetImmediate).toBeTypeOf("function");
    expect(setImmediate).not.toBe(unpatchedSetImmediate);
  });

  it("runs a stage's immediates, and the ones they schedule, before the next stage", async () => {
    const log: string[] = [];
    await runInSequentialTasksWithMode(
      "timers-phase",
      () => {
        setImmediate(() => {
          log.push("immediate");
          process.nextTick(() => log.push("tick"));
          setImmediate(() => log.push("nested immediate"));
        });
        void Promise.resolve().then(() => setImmediate(() => log.push("from microtask")));
        setTimeout(() => log.push("user timer"), 0);
      },
      () => log.push("stage 2"),
    );
    // The group resolves in its last timer, before the user's timer, which
    // was queued after every stage timer.
    expect(log).toEqual(["immediate", "tick", "from microtask", "nested immediate", "stage 2"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(log).toEqual([
      "immediate",
      "tick",
      "from microtask",
      "nested immediate",
      "stage 2",
      "user timer",
    ]);
  });

  it("keeps the async context, honours clearImmediate and the promise form", async () => {
    const als = new AsyncLocalStorage<string>();
    const log: string[] = [];
    await runInSequentialTasksWithMode(
      "timers-phase",
      () =>
        als.run("stage 1", () => {
          setImmediate(() => log.push(`context: ${als.getStore()}`));
          const cleared = setImmediate(() => log.push("cleared"));
          clearImmediate(cleared);
          // The module object, as CommonJS code reads it (an ESM named
          // import is a binding taken before the patch).
          const timersPromises = process.getBuiltinModule(
            "node:timers/promises",
          ) as typeof import("node:timers/promises");
          void timersPromises.setImmediate("value").then((value) => log.push(`promise: ${value}`));
        }),
      () => log.push("stage 2"),
    );
    expect(log).toEqual(["context: stage 1", "promise: value", "stage 2"]);
  });

  it("leaves setImmediate native outside a stage", async () => {
    const immediate = setImmediate(() => {});
    // A native Immediate, not vinext's stand-in.
    expect(Object.getOwnPropertySymbols(immediate)).not.toContain(
      Symbol.for("vinext.Immediate.internals"),
    );
    clearImmediate(immediate);
    const log: string[] = [];
    setTimeout(() => log.push("timer"), 0);
    setImmediate(() => log.push("immediate"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(log).toContain("immediate");
    expect(log).toContain("timer");
  });

  it("doesn't capture in a single-task group, where stages share one task", async () => {
    const log: string[] = [];
    await runInSequentialTasksWithMode(
      "single-task",
      () => {
        setImmediate(() => log.push("immediate"));
      },
      () => log.push("stage 2"),
    );
    expect(log).toEqual(["stage 2"]);
    await new Promise((resolve) => unpatchedSetImmediate!(resolve));
    expect(log).toEqual(["stage 2", "immediate"]);
  });
});
