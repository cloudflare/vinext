#!/usr/bin/env node

import { spawn } from "node:child_process";
import { mkdir, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { instructionCounter } from "./instruction-count.mjs";
import { processGroupCpuMs } from "./process-cpu.mjs";
import { reportPerformanceSample } from "./report-sample.mjs";

const repositoryRoot = process.env.VINEXT_PERF_TARGET_ROOT ?? process.cwd();
const benchmarkDir = join(repositoryRoot, "benchmarks");
const targetUser = process.env.VINEXT_PERF_TARGET_USER;
const profiling = process.env.VINEXT_PERF_PROFILE === "true";
const positional = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
const options = process.argv.slice(2).filter((argument) => argument.startsWith("--"));
const framework = positional[0];
const route = positional[1] ?? "/";
const appOption = options.find((option) => option.startsWith("--app="));
const expectedText = process.env.VINEXT_PERF_EXPECTED_TEXT ?? "Benchmark App";

if (framework !== "vinext" && framework !== "nextjs") {
  console.error(
    "Usage: node benchmarks/perf/cold-start.mjs <vinext|nextjs> [route] [--app=<name>]",
  );
  process.exit(1);
}

const projectDir = join(benchmarkDir, framework);
// --app=<name> runs the dev server in benchmarks/<name>/<framework> with binaries from projectDir.
const appDir = appOption
  ? join(benchmarkDir, appOption.slice("--app=".length), framework)
  : projectDir;
const timeoutMs = Number(process.env.VINEXT_PERF_TIMEOUT_MS ?? 120_000);
const benchmarkEnvironmentNames = Object.keys(process.env).filter((name) =>
  name.startsWith("VINEXT_PERF_"),
);

function targetEnvironment() {
  const environment = { ...process.env };
  for (const name of benchmarkEnvironmentNames) delete environment[name];
  return {
    ...environment,
    NEXT_TELEMETRY_DISABLED: "1",
    NO_COLOR: "1",
    VINEXT_NO_DEV_LOCK: "1",
  };
}

async function allocatePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : null;
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if (!port) throw new Error("Failed to allocate a benchmark port");
  return port;
}

async function cleanFrameworkCache() {
  const paths =
    framework === "vinext"
      ? [join(appDir, "node_modules/.vite"), join(appDir, ".vite")]
      : [join(appDir, ".next")];
  await Promise.all(paths.map(clearDirectory));
}

async function clearDirectory(path) {
  await mkdir(path, { recursive: true });
  const entries = await readdir(path);
  await Promise.all(
    entries.map((entry) => rm(join(path, entry), { recursive: true, force: true })),
  );
}

function commandFor(port) {
  let command;
  if (framework === "vinext") {
    // Run the checkout's own vite-plus entry, the one a global `vp` delegates
    // to, so the global CLI version is not an unrecorded input to every sample.
    // bin/vp would also enable Node's compile cache, which the base and head
    // benchmark users cannot share.
    const vpPath = join(projectDir, "node_modules/vite-plus/dist/bin.js");
    command = {
      command: globalThis.process.execPath,
      args: [vpPath, "dev", "--host", "127.0.0.1", "--port", String(port)],
    };
  } else {
    command = {
      command: process.env.VINEXT_PERF_NEXT_BIN ?? join(projectDir, "node_modules/.bin/next"),
      args: ["dev", "--turbopack", "-H", "127.0.0.1", "-p", String(port)],
    };
  }
  return targetUser && !profiling
    ? { command: "sudo", args: ["-u", targetUser, "--", command.command, ...command.args] }
    : command;
}

async function waitForRoute(url, child, output, getSpawnError) {
  const deadline = performance.now() + timeoutMs;

  while (performance.now() < deadline) {
    const spawnError = getSpawnError();
    if (spawnError) throw spawnError;
    if (child.exitCode !== null) {
      throw new Error(`Dev server exited with code ${child.exitCode}\n${output.join("")}`);
    }

    try {
      // Let an accepted request run until the overall deadline. A large app can compile
      // its first route for longer than any short per-request timeout, and aborting and
      // retrying would measure overlapping cancelled requests instead of one cold request.
      const signal = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now())));
      const response = await fetch(url, { signal });
      if (response.ok) {
        const body = await response.text();
        if (body.includes(expectedText)) return;
      }
    } catch {
      // The server is still starting.
    }

    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  throw new Error(`Dev server did not serve ${url} within ${timeoutMs}ms\n${output.join("")}`);
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

// perf stat writes its counts only when its workload exits, and ignores SIGINT while
// it waits for it; SIGTERM would kill it first. So interrupt the group before stopping it.
async function interruptProcessGroup(child) {
  try {
    if (child.pid) globalThis.process.kill(-child.pid, "SIGINT");
  } catch {
    return;
  }
  await waitForExit(child, 5_000);
}

async function stopProcessGroup(child) {
  const processGroupId = child.pid;
  try {
    if (processGroupId) globalThis.process.kill(-processGroupId, "SIGTERM");
  } catch {
    try {
      if (child.exitCode === null) child.kill("SIGTERM");
    } catch {
      // The launcher and its process group have already exited.
    }
  }

  await waitForExit(child, 2_000);

  if (child.exitCode === null) {
    try {
      if (processGroupId) globalThis.process.kill(-processGroupId, "SIGKILL");
    } catch {
      // The process exited between the checks.
    }
  }

  child.stdout.destroy();
  child.stderr.destroy();
}

async function main() {
  await cleanFrameworkCache();
  const port = await allocatePort();
  const counter = profiling ? null : instructionCounter();
  const { command, args } = counter ? counter.wrap(commandFor(port)) : commandFor(port);
  const output = [];
  let spawnError = null;
  const startedAt = performance.now();
  const child = spawn(command, args, {
    cwd: appDir,
    detached: true,
    env: targetEnvironment(),
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout.on("data", (chunk) => output.push(chunk.toString()));
  child.stderr.on("data", (chunk) => output.push(chunk.toString()));
  child.on("error", (error) => {
    spawnError = new Error(`Failed to start ${framework} dev server: ${error.message}`);
  });

  let measured;
  try {
    await waitForRoute(`http://127.0.0.1:${port}${route}`, child, output, () => spawnError);
    const durationMs = performance.now() - startedAt;
    // The dev server is detached, so it leads its own process group.
    const cpuMs = processGroupCpuMs(child.pid);
    if (counter) await counter.stop();
    measured = { durationMs, cpuMs };
  } finally {
    if (counter) await interruptProcessGroup(child);
    await stopProcessGroup(child);
  }
  await reportPerformanceSample(measured.durationMs, {
    cpuMs: measured.cpuMs,
    instructions: counter?.read() ?? null,
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exit(1);
});
