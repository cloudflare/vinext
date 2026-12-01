import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

// CPU time of benchmark subprocesses, read from /proc. Only Linux has it; elsewhere
// every helper returns null and samples carry wall time only.
const supported = process.platform === "linux";
let clockTicks = null;

function ticksPerSecond() {
  if (clockTicks === null) {
    try {
      clockTicks = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
    } catch {
      clockTicks = 100;
    }
    if (!Number.isFinite(clockTicks) || clockTicks <= 0) clockTicks = 100;
  }
  return clockTicks;
}

/** Fields after the parenthesised command name, which may itself contain spaces. */
function statFields(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  } catch {
    return null;
  }
}

// Offsets into statFields(): field 5 (pgrp) and 14-17 (utime, stime, cutime, cstime) of proc(5).
const PGRP = 2;
const UTIME = 11;

function cpuTicks(fields, includeChildren) {
  const own = Number(fields[UTIME]) + Number(fields[UTIME + 1]);
  return includeChildren ? own + Number(fields[UTIME + 2]) + Number(fields[UTIME + 3]) : own;
}

/** CPU time (ms) of this process's waited-for children so far. */
export function reapedChildrenCpuMs() {
  if (!supported) return null;
  const fields = statFields("self");
  if (!fields) return null;
  return ((Number(fields[UTIME + 2]) + Number(fields[UTIME + 3])) * 1000) / ticksPerSecond();
}

/**
 * CPU time (ms) used so far by every live process in a process group, plus the
 * children those processes have already waited for.
 */
export function processGroupCpuMs(processGroupId) {
  if (!supported || !processGroupId) return null;
  let ticks = 0;
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const fields = statFields(entry);
    if (!fields || Number(fields[PGRP]) !== processGroupId) continue;
    ticks += cpuTicks(fields, true);
  }
  return (ticks * 1000) / ticksPerSecond();
}
