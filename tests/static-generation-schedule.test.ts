import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import os from "node:os";
import { resolveNextConfig } from "../packages/vinext/src/config/next-config.js";
import {
  createStaticGenerationRetry,
  DEFAULT_STATIC_GENERATION_CONFIG,
  readStaticGenerationConfig,
  resolvePrerenderConcurrency,
  resolvePrerenderPoolSize,
  resolveStaticGenerationWorkers,
  staticGenerationRetryDelay,
  type StaticGenerationConfig,
} from "../packages/vinext/src/build/static-generation-schedule.js";

const GB = 1024 * 1024 * 1024;

function withConfig(overrides: Partial<StaticGenerationConfig>): StaticGenerationConfig {
  return { ...DEFAULT_STATIC_GENERATION_CONFIG, ...overrides };
}

describe("static generation config", () => {
  it("reads Next.js's experimental keys with its defaults", async () => {
    expect((await resolveNextConfig({})).staticGeneration).toEqual({
      cpus: undefined,
      memoryBasedWorkersCount: false,
      maxConcurrency: 8,
      minPagesPerWorker: 25,
      retryCount: 1,
    });

    const resolved = await resolveNextConfig({
      experimental: {
        cpus: 3,
        memoryBasedWorkersCount: true,
        staticGenerationMaxConcurrency: 2,
        staticGenerationMinPagesPerWorker: 10,
        staticGenerationRetryCount: 4,
      },
    });
    expect(resolved.staticGeneration).toEqual({
      cpus: 3,
      memoryBasedWorkersCount: true,
      maxConcurrency: 2,
      minPagesPerWorker: 10,
      retryCount: 4,
    });
  });

  it("falls back to the defaults for values that would stall the schedule", () => {
    expect(
      readStaticGenerationConfig({
        cpus: 0,
        staticGenerationMaxConcurrency: 0,
        staticGenerationMinPagesPerWorker: -1,
        staticGenerationRetryCount: 1.5,
      }),
    ).toEqual(DEFAULT_STATIC_GENERATION_CONFIG);
  });
});

describe("static generation scheduling", () => {
  beforeEach(() => {
    // Next.js's default cpus reads CircleCI's parallelism first.
    vi.stubEnv("CIRCLE_NODE_TOTAL", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function mockMachine(cores: number, totalmem: number, freemem = totalmem): void {
    vi.spyOn(os, "availableParallelism").mockReturnValue(cores);
    vi.spyOn(os, "totalmem").mockReturnValue(totalmem);
    vi.spyOn(os, "freemem").mockReturnValue(freemem);
  }

  it("uses cores - 1 workers by default, as Next.js's experimental.cpus", () => {
    mockMachine(16, 64 * GB);
    expect(resolveStaticGenerationWorkers(DEFAULT_STATIC_GENERATION_CONFIG)).toBe(15);

    mockMachine(1, 64 * GB);
    expect(resolveStaticGenerationWorkers(DEFAULT_STATIC_GENERATION_CONFIG)).toBe(1);

    vi.stubEnv("CIRCLE_NODE_TOTAL", "4");
    mockMachine(16, 64 * GB);
    expect(resolveStaticGenerationWorkers(DEFAULT_STATIC_GENERATION_CONFIG)).toBe(3);
  });

  it("caps the default worker count by the memory a render server needs", () => {
    mockMachine(16, 2 * GB);
    expect(resolveStaticGenerationWorkers(DEFAULT_STATIC_GENERATION_CONFIG)).toBe(1);

    mockMachine(16, 2.5 * GB);
    expect(resolveStaticGenerationWorkers(DEFAULT_STATIC_GENERATION_CONFIG)).toBe(2);
  });

  it("honours an explicit experimental.cpus", () => {
    mockMachine(16, 2 * GB);
    expect(resolveStaticGenerationWorkers(withConfig({ cpus: 6 }))).toBe(6);
  });

  it("sizes memoryBasedWorkersCount by free GB, at least 4", () => {
    mockMachine(16, 64 * GB, 6e9);
    expect(resolveStaticGenerationWorkers(withConfig({ memoryBasedWorkersCount: true }))).toBe(6);

    mockMachine(16, 64 * GB, 1e9);
    expect(resolveStaticGenerationWorkers(withConfig({ memoryBasedWorkersCount: true }))).toBe(4);

    mockMachine(4, 64 * GB, 32e9);
    expect(resolveStaticGenerationWorkers(withConfig({ memoryBasedWorkersCount: true }))).toBe(4);
  });

  it("gives each render server at least staticGenerationMinPagesPerWorker routes", () => {
    mockMachine(16, 64 * GB);

    expect(resolvePrerenderPoolSize(0)).toBe(1);
    expect(resolvePrerenderPoolSize(25)).toBe(1);
    expect(resolvePrerenderPoolSize(26)).toBe(2);
    expect(resolvePrerenderPoolSize(100)).toBe(4);
    expect(resolvePrerenderPoolSize(1000)).toBe(15);
    expect(resolvePrerenderPoolSize(100, withConfig({ minPagesPerWorker: 10 }))).toBe(10);
    expect(resolvePrerenderPoolSize(100, withConfig({ cpus: 2 }))).toBe(2);
  });

  it("caps the render servers by an explicit --prerender-concurrency", () => {
    mockMachine(16, 64 * GB);

    expect(resolvePrerenderPoolSize(1000, DEFAULT_STATIC_GENERATION_CONFIG, 3)).toBe(3);
    expect(resolvePrerenderPoolSize(1000, DEFAULT_STATIC_GENERATION_CONFIG, 1)).toBe(1);
  });

  it("renders staticGenerationMaxConcurrency routes per render server", () => {
    expect(resolvePrerenderConcurrency(1)).toBe(8);
    expect(resolvePrerenderConcurrency(4)).toBe(32);
    expect(resolvePrerenderConcurrency(0)).toBe(8);
    expect(resolvePrerenderConcurrency(3, withConfig({ maxConcurrency: 2 }))).toBe(6);
    // --prerender-concurrency is the total in flight.
    expect(resolvePrerenderConcurrency(4, DEFAULT_STATIC_GENERATION_CONFIG, 5)).toBe(5);
  });
});

describe("static generation retries", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("backs off from 500 ms, doubling up to 2 s, with up to 30% jitter", () => {
    expect(staticGenerationRetryDelay(0, () => 0)).toBe(500);
    expect(staticGenerationRetryDelay(1, () => 0)).toBe(1000);
    expect(staticGenerationRetryDelay(2, () => 0)).toBe(2000);
    expect(staticGenerationRetryDelay(5, () => 0)).toBe(2000);
    expect(staticGenerationRetryDelay(0, () => 1)).toBe(650);
    expect(staticGenerationRetryDelay(3, () => 1)).toBe(2600);
  });

  type Result = { status: "rendered" | "skipped" | "error" };

  function setup(maxAttempts: number, outcomes: Result["status"][]) {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const sleeps: number[] = [];
    const reported: Array<[string, Result]> = [];
    let calls = 0;
    const wrap = createStaticGenerationRetry<string, Result>({
      maxAttempts,
      label: (route) => route,
      onResult: (route, result) => reported.push([route, result]),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0,
    });
    const render = wrap(async () => ({ status: outcomes[Math.min(calls++, outcomes.length - 1)] }));
    return { render, info, sleeps, reported, calls: () => calls };
  }

  it("renders once and never retries with the default single attempt", async () => {
    const { render, sleeps, reported, info, calls } = setup(1, ["error", "rendered"]);

    expect(await render("/a", 0)).toEqual({ status: "error" });
    expect(calls()).toBe(1);
    expect(sleeps).toEqual([]);
    expect(info).not.toHaveBeenCalled();
    expect(reported).toEqual([["/a", { status: "error" }]]);
  });

  it("retries a failed route until it renders, reporting it once", async () => {
    const { render, sleeps, reported, info, calls } = setup(3, ["error", "error", "rendered"]);

    expect(await render("/a", 0)).toEqual({ status: "rendered" });
    expect(calls()).toBe(3);
    expect(sleeps).toEqual([500, 1000]);
    expect(info.mock.calls).toEqual([
      ["Failed to build /a (attempt 1 of 3). Retrying again shortly."],
      ["Failed to build /a (attempt 2 of 3). Retrying again shortly."],
    ]);
    expect(reported).toEqual([["/a", { status: "rendered" }]]);
  });

  it("stops after staticGenerationRetryCount attempts", async () => {
    const { render, sleeps, reported, info, calls } = setup(2, ["error"]);

    expect(await render("/a", 0)).toEqual({ status: "error" });
    expect(calls()).toBe(2);
    expect(sleeps).toEqual([500]);
    expect(info.mock.calls.at(-1)).toEqual(["Failed to build /a after 2 attempts."]);
    expect(reported).toEqual([["/a", { status: "error" }]]);
  });

  it("does not retry skipped or rendered routes", async () => {
    const skipped = setup(3, ["skipped"]);
    expect(await skipped.render("/a", 0)).toEqual({ status: "skipped" });
    expect(skipped.calls()).toBe(1);

    const rendered = setup(3, ["rendered"]);
    expect(await rendered.render("/b", 0)).toEqual({ status: "rendered" });
    expect(rendered.calls()).toBe(1);
  });
});
