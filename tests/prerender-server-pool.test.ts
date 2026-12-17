import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolvePrerenderPoolSize,
  startPrerenderServerPool,
} from "../packages/vinext/src/build/prerender-server-pool.js";

describe("prerender server pool sizing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mockMachine(cores: number, totalmem: number): void {
    vi.spyOn(os, "availableParallelism").mockReturnValue(cores);
    vi.spyOn(os, "totalmem").mockReturnValue(totalmem);
  }

  it("keeps small prerenders in the in-process server", () => {
    mockMachine(16, 64 * 1024 * 1024 * 1024);

    expect(resolvePrerenderPoolSize(47)).toBe(1);
  });

  it("caps by routes, cores, memory, and the explicit worker override", () => {
    mockMachine(16, 64 * 1024 * 1024 * 1024);

    expect(resolvePrerenderPoolSize(96, 2)).toBe(2);
    expect(resolvePrerenderPoolSize(384)).toBe(8);

    mockMachine(4, 64 * 1024 * 1024 * 1024);
    expect(resolvePrerenderPoolSize(384)).toBe(3);

    mockMachine(16, 2 * 1024 * 1024 * 1024);
    expect(resolvePrerenderPoolSize(384)).toBe(1);

    mockMachine(16, 2.5 * 1024 * 1024 * 1024);
    expect(resolvePrerenderPoolSize(384)).toBe(2);
  });

  it("treats an explicit concurrency of 1 as opting out of the process pool", () => {
    mockMachine(16, 64 * 1024 * 1024 * 1024);

    expect(resolvePrerenderPoolSize(384, 1)).toBe(1);
  });

  function writeWorkerEntry(source: string): { dir: string; entry: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-prerender-pool-worker-"));
    const entry = path.join(dir, "worker.js");
    fs.writeFileSync(entry, source, "utf-8");
    return { dir, entry };
  }

  it("starts and closes stub render workers", async () => {
    const { dir, entry } = writeWorkerEntry(`
      process.send({ type: "vinext:prerender-server-ready", port: 30000 + (process.pid % 10000) });
      setInterval(() => {}, 1000);
    `);

    try {
      const pool = await startPrerenderServerPool(dir, 2, { entry });
      try {
        expect(pool.ports).toHaveLength(2);
        expect(pool.ports.every((port) => typeof port === "number")).toBe(true);
        expect(() => pool.assertHealthy()).not.toThrow();
      } finally {
        await pool.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores IPC messages that application code sends before startup", async () => {
    const { dir, entry } = writeWorkerEntry(`
      process.send({ type: "ready", port: 1 });
      process.send({ type: "error", error: "not vinext" });
      process.send({ type: "vinext:prerender-server-ready", port: 4126 });
      setInterval(() => {}, 1000);
    `);

    try {
      const pool = await startPrerenderServerPool(dir, 1, { entry });
      try {
        expect(pool.ports).toEqual([4126]);
      } finally {
        await pool.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts render workers in the Next production-build phase", async () => {
    const { dir, entry } = writeWorkerEntry(`
      if (
        process.env.VINEXT_PRERENDER !== "1" ||
        process.env.NEXT_PHASE !== "phase-production-build" ||
        process.env.VINEXT_PRERENDER_RSC_ENTRY_PATH !== "application-entry.js" ||
        process.env.VINEXT_PRERENDER_SERVER_DIR !== "server-artifacts"
      ) {
        process.send({ type: "vinext:prerender-server-error", error: JSON.stringify({
          VINEXT_PRERENDER: process.env.VINEXT_PRERENDER,
          NEXT_PHASE: process.env.NEXT_PHASE,
          VINEXT_PRERENDER_RSC_ENTRY_PATH: process.env.VINEXT_PRERENDER_RSC_ENTRY_PATH,
          VINEXT_PRERENDER_SERVER_DIR: process.env.VINEXT_PRERENDER_SERVER_DIR,
        }) });
      } else {
        process.send({ type: "vinext:prerender-server-ready", port: 4125 });
      }
      setInterval(() => {}, 1000);
    `);

    try {
      const pool = await startPrerenderServerPool(dir, 1, {
        entry,
        rscEntryPath: "application-entry.js",
        serverDir: "server-artifacts",
      });
      await pool.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails assertHealthy immediately after a worker transport error", async () => {
    const { dir, entry } = writeWorkerEntry(`
      process.send({ type: "vinext:prerender-server-ready", port: 4124 });
      setInterval(() => {}, 1000);
    `);

    try {
      const pool = await startPrerenderServerPool(dir, 1, { entry });
      try {
        pool.recordRenderError(new Error("renderPage returned 500"));
        expect(() => pool.assertHealthy()).not.toThrow();

        const transportError = Object.assign(new TypeError("fetch failed"), {
          cause: { code: "ECONNRESET" },
        });
        pool.recordRenderError(transportError);
        expect(() => pool.assertHealthy()).toThrow(/request failed \(ECONNRESET\)/);
      } finally {
        await pool.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails assertHealthy when a ready worker exits unexpectedly", async () => {
    const { dir, entry } = writeWorkerEntry(`
      process.send({ type: "vinext:prerender-server-ready", port: 4123 });
      setTimeout(() => process.exit(42), 25);
    `);

    try {
      const pool = await startPrerenderServerPool(dir, 1, { entry });
      try {
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(() => pool.assertHealthy()).toThrow(/exited unexpectedly .*code 42/);
        // It exited on its own, so it isn't an out-of-memory kill.
        expect(() => pool.assertHealthy()).toThrow(/Any error it printed is above\.$/);
      } finally {
        await pool.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // A worker can fail after the last response, before the build closes the
  // pool; close() still notices that it exited on its own.
  it("fails assertHealthy after close() for a worker that exited on its own", async () => {
    const { dir, entry } = writeWorkerEntry(`
      process.send({ type: "vinext:prerender-server-ready", port: 4127 });
      setTimeout(() => process.exit(1), 10);
    `);

    try {
      const pool = await startPrerenderServerPool(dir, 1, { entry });
      // Block the event loop while the worker exits, so close() starts before
      // the exit is observed.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      await pool.close();
      expect(() => pool.assertHealthy()).toThrow(/exited unexpectedly .*code 1/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails assertHealthy after close() for a worker that exited 0 on its own", async () => {
    const { dir, entry } = writeWorkerEntry(`
      process.send({ type: "vinext:prerender-server-ready", port: 4130 });
      setTimeout(() => process.exit(0), 10);
    `);

    try {
      const pool = await startPrerenderServerPool(dir, 1, { entry });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      await pool.close();
      expect(() => pool.assertHealthy()).toThrow(/exited unexpectedly .*code 0/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Windows has no signals: a worker that signals itself exits with code 1
  // there, like the worker above that exited on its own.
  it.skipIf(process.platform === "win32")(
    "fails assertHealthy after close() for a worker killed by another signal",
    async () => {
      const { dir, entry } = writeWorkerEntry(`
        process.send({ type: "vinext:prerender-server-ready", port: 4129 });
        setTimeout(() => process.kill(process.pid, "SIGTERM"), 10);
      `);

      try {
        const pool = await startPrerenderServerPool(dir, 1, { entry });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
        await pool.close();
        expect(() => pool.assertHealthy()).toThrow(/signal SIGTERM/);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("doesn't fail assertHealthy for workers that close() kills", async () => {
    const { dir, entry } = writeWorkerEntry(`
      process.send({ type: "vinext:prerender-server-ready", port: 4128 });
      setInterval(() => {}, 1000);
    `);

    try {
      const pool = await startPrerenderServerPool(dir, 1, { entry });
      await pool.close();
      expect(() => pool.assertHealthy()).not.toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("explains a worker that exits on an uncaught Next.js API signal", async () => {
    const { dir, entry } = writeWorkerEntry(`
      process.send({ type: "vinext:prerender-server-ready", port: 4125 });
      setTimeout(() => process.exit(78), 25);
    `);

    try {
      const pool = await startPrerenderServerPool(dir, 1, { entry });
      try {
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(() => pool.assertHealthy()).toThrow(
          /code 78.*A Next\.js API that uses exceptions to signal framework behavior was uncaught/,
        );
      } finally {
        await pool.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Windows has no signals or OOM killer. The next two tests cover how a
  // worker that aborts or crashes ends there.
  it.skipIf(process.platform === "win32")(
    "suggests an out-of-memory kill for a worker killed by a signal",
    async () => {
      const { dir, entry } = writeWorkerEntry(`
        process.send({ type: "vinext:prerender-server-ready", port: 4126 });
        setTimeout(() => process.kill(process.pid, "SIGKILL"), 25);
      `);

      try {
        const pool = await startPrerenderServerPool(dir, 1, { entry });
        try {
          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(() => pool.assertHealthy()).toThrow(/signal SIGKILL.*out-of-memory kill/);
        } finally {
          await pool.close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // On Windows, Node ends an aborted process (V8's heap-limit abort included)
  // with exit code 134 instead of SIGABRT.
  it("suggests an out-of-memory kill for a worker that aborts", async () => {
    const { dir, entry } = writeWorkerEntry(`
      process.send({ type: "vinext:prerender-server-ready", port: 4131 });
      setTimeout(() => process.exit(134), 25);
    `);

    try {
      const pool = await startPrerenderServerPool(dir, 1, { entry });
      try {
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(() => pool.assertHealthy()).toThrow(/code 134, signal null.*out-of-memory kill/);
      } finally {
        await pool.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Windows ends a crashed process with its NTSTATUS error as the exit code,
  // here STATUS_STACK_OVERFLOW. POSIX exit codes stop at 255, and a crash
  // there is a signal, which the signal test above covers.
  it.runIf(process.platform === "win32")(
    "suggests an out-of-memory kill for a worker that crashes",
    async () => {
      const { dir, entry } = writeWorkerEntry(`
        process.send({ type: "vinext:prerender-server-ready", port: 4132 });
        setTimeout(() => process.exit(0xc00000fd), 25);
      `);

      try {
        const pool = await startPrerenderServerPool(dir, 1, { entry });
        try {
          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(() => pool.assertHealthy()).toThrow(
            /code 3221225725, signal null.*out-of-memory kill/,
          );
        } finally {
          await pool.close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("rejects when a worker exits before reporting ready", async () => {
    const { dir, entry } = writeWorkerEntry("process.exit(0);");

    try {
      await expect(startPrerenderServerPool(dir, 1, { entry })).rejects.toThrow(
        "exited during startup (code 0, signal null)",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
