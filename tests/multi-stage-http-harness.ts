import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { packageBin } from "./package-bin.js";

// Builds an HTTP multi-stage fixture (tests/fixtures/multi-stage-http*) and
// runs its request and response stages as two independent Node processes.

const ROOT = process.cwd();
const VP_CLI = packageBin(ROOT, "vite-plus", "vp");
const READY_PREFIX = "VINEXT_HTTP_STAGE_READY:";
export const STAGE_TOKEN = "multi-stage-http-test-token";

export type ManifestEntry = {
  dynamicImports?: string[];
  file: string;
  imports?: string[];
  isEntry?: boolean;
  src?: string;
};

export type StageServer = {
  logs: string[];
  origin: string;
  process: ChildProcess;
};

export type MultiStageHttpApp = {
  manifest: Record<string, ManifestEntry>;
  requestServer: StageServer;
  responseServer: StageServer;
  stop(): Promise<void>;
};

function spawnAndWait(
  cwd: string,
  command: string,
  args: string[],
  env?: Record<string, string | undefined>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output: string[] = [];
    child.stdout?.on("data", (chunk) => output.push(String(chunk)));
    child.stderr?.on("data", (chunk) => output.push(String(chunk)));
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve(output.join(""));
      else reject(new Error(`${command} exited with code ${code}\n${output.join("")}`));
    });
  });
}

function startStageServer(
  cwd: string,
  entry: string,
  port: number,
  env?: Record<string, string | undefined>,
): Promise<StageServer> {
  return new Promise((resolve, reject) => {
    const logs: string[] = [];
    const child = spawn(process.execPath, [entry], {
      cwd,
      env: { ...process.env, PORT: String(port), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`Timed out starting ${entry}\n${logs.join("")}`));
    }, 10_000);
    let pending = "";
    const onOutput = (chunk: Buffer) => {
      const text = String(chunk);
      logs.push(text);
      pending += text;
      const match = pending.match(/VINEXT_HTTP_STAGE_READY:(\d+)/);
      if (!match) return;
      clearTimeout(timeout);
      resolve({ logs, origin: `http://127.0.0.1:${match[1]}`, process: child });
    };
    child.stdout?.on("data", onOutput);
    child.stderr?.on("data", onOutput);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      if (!pending.includes(READY_PREFIX)) {
        reject(new Error(`${entry} exited with code ${code}\n${logs.join("")}`));
      }
    });
  });
}

function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Missing reserved HTTP stage address"));
        return;
      }
      server.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

async function stopStageServer(server: StageServer | undefined): Promise<void> {
  if (!server || server.process.exitCode !== null) return;
  const exited = new Promise<void>((resolve) => server.process.once("exit", () => resolve()));
  server.process.kill("SIGTERM");
  await exited;
}

export function findEntry(
  manifest: Record<string, ManifestEntry>,
  sourceSuffix: string,
): [string, ManifestEntry] {
  const match = Object.entries(manifest).find(
    ([key, entry]) =>
      entry.isEntry && (key.endsWith(sourceSuffix) || entry.src?.endsWith(sourceSuffix)),
  );
  if (!match) throw new Error(`Missing built entry for ${sourceSuffix}`);
  return match;
}

/**
 * Build the fixture with `vp build`, then start its request and response
 * stages, each pointed at the other. `stop()` ends both and removes the
 * `node_modules` link this created.
 */
export async function startMultiStageHttpApp(
  fixtureRoot: string,
  options: { responseEnv?: Record<string, string | undefined> } = {},
): Promise<MultiStageHttpApp> {
  const fixtureNodeModules = path.join(fixtureRoot, "node_modules");
  let createdNodeModules = false;
  let requestServer: StageServer | undefined;
  let responseServer: StageServer | undefined;
  const stop = async () => {
    await Promise.all([stopStageServer(requestServer), stopStageServer(responseServer)]);
    if (createdNodeModules) fs.rmSync(fixtureNodeModules);
  };

  try {
    if (!fs.existsSync(fixtureNodeModules)) {
      fs.symlinkSync(
        path.join(ROOT, "tests/fixtures/pages-basic/node_modules"),
        fixtureNodeModules,
      );
      createdNodeModules = true;
    }
    const buildOutput = await spawnAndWait(fixtureRoot, process.execPath, [VP_CLI, "build"]);
    const manifestPath = path.join(fixtureRoot, "dist/server/.vite/manifest.json");
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`HTTP stage build did not emit a server manifest\n${buildOutput}`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<
      string,
      ManifestEntry
    >;
    const [, responseEntry] = findEntry(manifest, "http-stage-response.ts");
    const [, requestEntry] = findEntry(manifest, "http-stage-request.ts");
    const [requestPort, responsePort] = await Promise.all([reservePort(), reservePort()]);
    const serverRoot = path.join(fixtureRoot, "dist/server");
    const requestStart = startStageServer(
      fixtureRoot,
      path.join(serverRoot, requestEntry.file),
      requestPort,
      {
        VINEXT_RESPONSE_STAGE_ORIGIN: `http://127.0.0.1:${responsePort}`,
        VINEXT_STAGE_TOKEN: STAGE_TOKEN,
      },
    ).then((server) => (requestServer = server));
    const responseStart = startStageServer(
      fixtureRoot,
      path.join(serverRoot, responseEntry.file),
      responsePort,
      {
        VINEXT_REQUEST_STAGE_ORIGIN: `http://127.0.0.1:${requestPort}`,
        VINEXT_STAGE_TOKEN: STAGE_TOKEN,
        ...options.responseEnv,
      },
    ).then((server) => (responseServer = server));
    // Settle both before failing, so `stop()` ends whichever one did start.
    const started = await Promise.allSettled([requestStart, responseStart]);
    for (const result of started) if (result.status === "rejected") throw result.reason;
    return { manifest, requestServer: requestServer!, responseServer: responseServer!, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
