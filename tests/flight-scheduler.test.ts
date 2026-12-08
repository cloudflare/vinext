import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  FLIGHT_SERVER_BUILD_RE,
  rewriteFlightServerScheduling,
} from "../packages/vinext/src/plugins/flight-scheduler.js";
import {
  FLIGHT_SCHEDULER_PATCHED_BUILDS_KEY,
  FlightWorkQueue,
  runWithFlightWorkQueue,
} from "../packages/vinext/src/shims/internal/flight-scheduler.js";
import { runStagesSettlingOutput } from "../packages/vinext/src/server/app-runtime-prerender-stages.js";

const g = globalThis as unknown as Record<PropertyKey, unknown>;
const PATCHED_KEY = Symbol.for(FLIGHT_SCHEDULER_PATCHED_BUILDS_KEY);

// The shape of React's two scheduling sites, minified as in a production build.
const FAKE_FLIGHT_BUILD = [
  '"use strict";',
  "var userTimer = function(){ setTimeout(function(){ log.push('user') }, 0) };",
  "function pingTask(e,t){e.pingedTasks.push(t);1===e.pingedTasks.length&&(e.flushScheduled=null!==e.destination,21===e.type||10===e.status?scheduleMicrotask(function(){return performWork(e)}):setTimeout(function(){return performWork(e)},0))}",
  "function enqueueFlush(e){!1===e.flushScheduled&&0===e.pingedTasks.length&&null!==e.destination&&(e.flushScheduled=!0,setTimeout(function(){e.flushScheduled=!1;flushCompletedChunks(e)},0))}",
  "function performWork(e){log.push('work')}",
  "function flushCompletedChunks(e){log.push('flush')}",
  "exports.pingTask = pingTask; exports.enqueueFlush = enqueueFlush; exports.userTimer = userTimer;",
].join("\n");

const FAKE_ID = "/x/node_modules/react-server-dom-webpack/cjs/react-server-dom-webpack-server.edge.production.js";

function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function evaluate(code: string, log: string[]) {
  const module = { exports: {} as Record<string, (...args: unknown[]) => void> };
  new Function("exports", "log", "scheduleMicrotask", code)(module.exports, log, queueMicrotask);
  return module.exports;
}

afterEach(() => {
  delete g[PATCHED_KEY];
});

describe("rewriteFlightServerScheduling", () => {
  it("matches every Flight server build and nothing else", () => {
    expect(FLIGHT_SERVER_BUILD_RE.test(FAKE_ID)).toBe(true);
    expect(
      FLIGHT_SERVER_BUILD_RE.test(
        "/x/plugin-rsc/dist/vendor/react-server-dom/cjs/react-server-dom-webpack-server.node.development.js?v=1",
      ),
    ).toBe(true);
    expect(
      FLIGHT_SERVER_BUILD_RE.test(
        "/x/react-server-dom-webpack/cjs/react-server-dom-webpack-client.edge.production.js",
      ),
    ).toBe(false);
  });

  it("rewrites React's two scheduling calls and leaves a user's timer alone", () => {
    const code = rewriteFlightServerScheduling(FAKE_FLIGHT_BUILD, FAKE_ID)!;
    expect(code.match(/__vinext_scheduleFlightWork\(setTimeout,/g)).toHaveLength(2);
    expect(code).toContain("setTimeout(function(){ log.push('user') }, 0)");
    // The prelude goes after the directive, which must stay first.
    expect(code.startsWith('"use strict";')).toBe(true);
    // Already rewritten: left alone.
    expect(rewriteFlightServerScheduling(code, FAKE_ID)).toBeNull();
  });

  it("fails loudly when a scheduling site isn't found", () => {
    const withoutFlush = FAKE_FLIGHT_BUILD.replace("function enqueueFlush(", "function enqueueFlushX(");
    expect(() => rewriteFlightServerScheduling(withoutFlush, FAKE_ID)).toThrow(/enqueueFlush/);
    const twoTimers = FAKE_FLIGHT_BUILD.replace(
      "flushCompletedChunks(e)},0))}",
      "flushCompletedChunks(e)},0),setTimeout(function(){},0))}",
    );
    expect(() => rewriteFlightServerScheduling(twoTimers, FAKE_ID)).toThrow(/vinext:flight-scheduler/);
  });

  it("rewrites every published Flight server build once per site", () => {
    const require = createRequire(path.resolve("packages/vinext/package.json"));
    const vendor = path.join(
      path.dirname(require.resolve("@vitejs/plugin-rsc/package.json")),
      "dist/vendor/react-server-dom/cjs",
    );
    for (const runtime of ["edge", "node"]) {
      for (const flavor of ["production", "development"]) {
        const id = path.join(vendor, `react-server-dom-webpack-server.${runtime}.${flavor}.js`);
        const code = rewriteFlightServerScheduling(readFileSync(id, "utf8"), id)!;
        expect(code.match(/__vinext_scheduleFlightWork\((?:setTimeout|setImmediate),/g)).toHaveLength(2);
        // Still valid JavaScript.
        expect(() => new Function("exports", "require", "module", code)).not.toThrow();
      }
    }
  });

  it("schedules as React asked outside a queue, and through the queue inside one", async () => {
    const log: string[] = [];
    const flight = evaluate(rewriteFlightServerScheduling(FAKE_FLIGHT_BUILD, FAKE_ID)!, log);
    expect(typeof g[PATCHED_KEY]).toBe("number");
    const request = () => ({ pingedTasks: [], type: 20, status: 0, destination: {}, flushScheduled: false });

    flight.pingTask(request(), {});
    expect(log).toEqual([]);
    await nextTask();
    expect(log).toEqual(["work"]);

    log.length = 0;
    const queue = new FlightWorkQueue();
    runWithFlightWorkQueue(queue, () => {
      flight.pingTask(request(), {});
      flight.enqueueFlush(request());
      flight.userTimer();
    });
    expect(queue.scheduled).toBe(2);
    await queue.drain();
    // React's work ran without a task boundary; the user's timer didn't.
    expect(log).toEqual(["work", "flush"]);
    await nextTask();
    expect(log).toEqual(["work", "flush", "user"]);
  });
});

describe("FlightWorkQueue", () => {
  it("drains queued work once, in order, with the work it queues", async () => {
    const queue = new FlightWorkQueue();
    const log: string[] = [];
    const schedule = (callback: () => void) => setTimeout(callback, 0);
    runWithFlightWorkQueue(queue, () => {
      queue.add(schedule, () => {
        log.push("a");
        // Queued from inside a drained callback: same queue, same drain.
        void Promise.resolve().then(() => queue.add(schedule, () => log.push("c"), []));
      }, []);
      queue.add(schedule, () => log.push("b"), []);
    });
    expect(queue.hasPending()).toBe(true);
    await queue.drain();
    expect(log).toEqual(["a", "b", "c"]);
    expect(queue.hasPending()).toBe(false);
    // Their own timers fire later and run nothing.
    await nextTask();
    await nextTask();
    expect(log).toEqual(["a", "b", "c"]);
  });

  it("runs a callback in the async context it was scheduled in", async () => {
    const { AsyncLocalStorage } = await import("node:async_hooks");
    const als = new AsyncLocalStorage<string>();
    const queue = new FlightWorkQueue();
    let seen: string | undefined;
    als.run("render", () =>
      queue.add((cb: () => void) => setTimeout(cb, 0), () => (seen = als.getStore()), []),
    );
    await queue.drain();
    expect(seen).toBe("render");
  });
});

describe("runStagesSettlingOutput with a rewritten Flight build", () => {
  it("drains the render's Flight work before the next stage, and no user timer", async () => {
    g[PATCHED_KEY] = 1;
    const log: string[] = [];
    const hook = g[Symbol.for("vinext.flightScheduler")] as (
      schedule: (cb: () => void, ms: number) => unknown,
      callback: () => void,
      ms: number,
    ) => unknown;
    const controller = new AbortController();
    await runStagesSettlingOutput(
      [
        {
          run: () => {
            // A render whose work pings again, then flushes; and a user timer.
            hook(setTimeout, () => {
              log.push("work 1");
              void Promise.resolve().then(() =>
                hook(setTimeout, () => {
                  log.push("work 2");
                  hook(setTimeout, () => log.push("flush"), 0);
                }, 0),
              );
            }, 0);
            setTimeout(() => log.push("user"), 0);
          },
        },
        { run: () => log.push("stage 2") },
      ],
      {
        cacheTasks: null,
        signal: controller.signal,
        waitSignal: controller.signal,
        bytesWritten: () => 0,
      },
    );
    expect(log).toEqual(["work 1", "work 2", "flush", "stage 2"]);
    await nextTask();
    expect(log).toEqual(["work 1", "work 2", "flush", "stage 2", "user"]);
  });

  it("waits for a pending cache fill, then drains what it pinged", async () => {
    g[PATCHED_KEY] = 1;
    const log: string[] = [];
    const hook = g[Symbol.for("vinext.flightScheduler")] as (
      schedule: (cb: () => void, ms: number) => unknown,
      callback: () => void,
      ms: number,
    ) => unknown;
    let pending = false;
    let settleFill!: () => void;
    const fill = new Promise<void>((resolve) => (settleFill = resolve));
    const controller = new AbortController();
    await runStagesSettlingOutput(
      [
        {
          run: () => {
            pending = true;
            void fill.then(() => {
              pending = false;
              hook(setTimeout, () => log.push("work after fill"), 0);
            });
            setTimeout(settleFill, 5);
          },
        },
        { run: () => log.push("stage 2") },
      ],
      {
        cacheTasks: { hasPending: () => pending, waitForSettled: () => fill },
        signal: controller.signal,
        waitSignal: controller.signal,
        bytesWritten: () => 0,
      },
    );
    expect(log).toEqual(["work after fill", "stage 2"]);
  });
});
