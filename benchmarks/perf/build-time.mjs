#!/usr/bin/env node

import { spawn } from "node:child_process";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { instructionCounter } from "./instruction-count.mjs";
import { reapedChildrenCpuMs } from "./process-cpu.mjs";
import { reportPerformanceSample } from "./report-sample.mjs";

const repositoryRoot = process.env.VINEXT_PERF_TARGET_ROOT ?? process.cwd();
const benchmarkDir = join(repositoryRoot, "benchmarks");
const targetUser = process.env.VINEXT_PERF_TARGET_USER;
const profiling = process.env.VINEXT_PERF_PROFILE === "true";
const framework = process.argv[2];
const timeoutMs = Number(process.env.VINEXT_PERF_TIMEOUT_MS ?? 180_000);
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
  };
}

if (framework !== "vinext" && framework !== "nextjs") {
  console.error("Usage: node benchmarks/perf/build-time.mjs <vinext|nextjs>");
  process.exit(1);
}

const projectDir = join(benchmarkDir, framework);

async function cleanBuildOutput() {
  const outputDirectory = join(projectDir, framework === "vinext" ? "dist" : ".next");
  await mkdir(outputDirectory, { recursive: true });
  const entries = await readdir(outputDirectory);
  await Promise.all(
    entries.map((entry) => rm(join(outputDirectory, entry), { recursive: true, force: true })),
  );
}

function buildCommand() {
  let command;
  if (framework === "vinext") {
    // Run the checkout's own vite-plus entry, the one a global `vp` delegates
    // to, so the global CLI version is not an unrecorded input to every sample.
    // bin/vp would also enable Node's compile cache, which the base and head
    // benchmark users cannot share.
    const vpPath = join(projectDir, "node_modules/vite-plus/dist/bin.js");
    command = {
      command: globalThis.process.execPath,
      args: [vpPath, "build"],
    };
  } else {
    command = {
      command: process.env.VINEXT_PERF_NEXT_BIN ?? join(projectDir, "node_modules/.bin/next"),
      args: ["build", "--turbopack"],
    };
  }
  return targetUser && !profiling
    ? { command: "sudo", args: ["-u", targetUser, "--", command.command, ...command.args] }
    : command;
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

  await Promise.race([
    child.exitCode === null
      ? new Promise((resolve) => child.once("exit", resolve))
      : Promise.resolve(),
    new Promise((resolve) => setTimeout(resolve, 2_000)),
  ]);

  if (child.exitCode === null) {
    try {
      if (processGroupId) globalThis.process.kill(-processGroupId, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // The process exited between the checks.
      }
    }
  }
}

async function main() {
  await cleanBuildOutput();
  const counter = profiling ? null : instructionCounter();
  const { command, args } = counter ? counter.wrap(buildCommand()) : buildCommand();
  if (profiling) {
    globalThis.process.chdir(projectDir);
    globalThis.process.execve(command, [command, ...args], targetEnvironment());
  }
  const cpuBefore = reapedChildrenCpuMs();
  const startedAt = performance.now();
  const child = spawn(command, args, {
    cwd: projectDir,
    detached: true,
    env: targetEnvironment(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = [];
  child.stdout.on("data", (chunk) => output.push(chunk.toString()));
  child.stderr.on("data", (chunk) => output.push(chunk.toString()));

  let timeoutId;
  try {
    const result = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }));
    });
    const timeout = new Promise(
      (_, reject) =>
        (timeoutId = setTimeout(
          () => reject(new Error(`${framework} build timed out after ${timeoutMs}ms`)),
          timeoutMs,
        )),
    );
    const { code, signal } = await Promise.race([result, timeout]);
    if (code !== 0) {
      throw new Error(
        `${framework} build exited with ${signal ? `signal ${signal}` : `code ${code}`}\n${output.join("")}`,
      );
    }
    const durationMs = performance.now() - startedAt;
    // The exit event fires once libuv has waited for the build, so its CPU time
    // (and that of any children it waited for) is in this process's cutime.
    const cpuAfter = reapedChildrenCpuMs();
    await reportPerformanceSample(durationMs, {
      cpuMs: cpuBefore === null || cpuAfter === null ? null : cpuAfter - cpuBefore,
      instructions: counter?.read() ?? null,
    });
  } finally {
    clearTimeout(timeoutId);
    await stopProcessGroup(child);
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exit(1);
});
