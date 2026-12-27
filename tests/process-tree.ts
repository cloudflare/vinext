import { spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";

/**
 * Ends `child` and the processes it started, then waits for `child` to exit.
 * On POSIX, `child` must lead its own process group (spawned with `detached`).
 */
export async function killProcessTree(child: ChildProcess | null | undefined): Promise<void> {
  if (child?.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  if (process.platform === "win32") {
    // `child.kill()` would end only `child`, and its children would keep running.
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch (error) {
      // The group is gone, so `child` has exited too.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  await exited;
}
