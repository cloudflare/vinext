import { execFileSync } from "node:child_process";
import { createReadStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// User-space instruction counts of a benchmark subprocess tree, from `perf stat`.
// They depend on the work done, not on how busy the machine is, so they are far
// steadier than wall or CPU time on shared hardware. Enabled by pointing
// VINEXT_PERF_PERF_BIN at a perf binary on a machine that exposes hardware counters.

/** @returns {null | { wrap(command: {command: string, args: string[]}): {command: string, args: string[]}, stop(): Promise<void>, read(): number | null }} */
export function instructionCounter() {
  const perf = process.env.VINEXT_PERF_PERF_BIN;
  if (!perf || process.platform !== "linux") return null;
  const directory = mkdtempSync(join(tmpdir(), "vinext-perf-stat-"));
  const output = join(directory, "stat.csv");
  const control = join(directory, "control");
  const ack = join(directory, "ack");
  execFileSync("mkfifo", [control, ack]);

  return {
    wrap(command) {
      return {
        command: perf,
        args: [
          "stat",
          "-x",
          ",",
          "-e",
          "instructions:u",
          `--control=fifo:${control},${ack}`,
          "-o",
          output,
          "--",
          command.command,
          ...command.args,
        ],
      };
    },
    // Stop counting now (the measured point), even though the workload keeps running
    // until it is shut down. perf holds both FIFOs open read-write, so neither open blocks.
    async stop() {
      writeFileSync(control, "disable\n");
      await new Promise((resolve) => {
        const stream = createReadStream(ack);
        const timeout = setTimeout(done, 1_000);
        function done() {
          clearTimeout(timeout);
          stream.destroy();
          resolve();
        }
        stream.once("data", done);
        stream.once("error", done);
      });
    },
    read() {
      try {
        for (const line of readFileSync(output, "utf8").split("\n")) {
          const fields = line.split(",");
          if (fields[2]?.startsWith("instructions")) {
            const count = Number(fields[0]);
            return Number.isFinite(count) && count > 0 ? count : null;
          }
        }
        return null;
      } catch {
        return null;
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  };
}
