/**
 * Starts the current directory's standalone output from a copy outside the
 * repository. Used by the Playwright webServer config.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-standalone-"));
fs.cpSync("dist/standalone", dir, { recursive: true });
await import(pathToFileURL(path.join(dir, "server.js")).href);
