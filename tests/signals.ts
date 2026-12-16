import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";

type Signal = "SIGINT" | "SIGTERM";

// On Windows, `kill` ends a process without running its signal handlers, so the
// process emits the signal itself, and ends if nothing handles it.
const IS_WINDOWS = process.platform === "win32";
const RECEIVE_SIGNALS = `data:text/javascript,${encodeURIComponent(`
  process.on("message", (signal) => {
    if (!process.emit(signal, signal)) process.kill(process.pid, signal);
  });
  process.channel.unref();
`)}`;

/** Spawns a Node process that `sendSignal` can signal. */
export function spawnNode(
  args: string[],
  options: Pick<SpawnOptions, "cwd" | "env">,
): ChildProcess {
  if (!IS_WINDOWS) return spawn(process.execPath, args, { ...options, stdio: "pipe" });
  return spawn(process.execPath, ["--import", RECEIVE_SIGNALS, ...args], {
    ...options,
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
}

export function sendSignal(child: ChildProcess, signal: Signal): void {
  if (IS_WINDOWS) child.send(signal);
  else child.kill(signal);
}

/** Returns code that sends `signal` to the process that runs it. */
export function signalSelf(signal: Signal): string {
  return IS_WINDOWS
    ? `process.emit("${signal}", "${signal}")`
    : `process.kill(process.pid, "${signal}")`;
}
