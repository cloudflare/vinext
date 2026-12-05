/**
 * Links the current directory's node_modules to another package's, unless it
 * already has one. Used by the Playwright webServer config for fixtures that
 * aren't workspace packages.
 *
 * Usage: node --no-warnings link-node-modules.mts <node-modules-dir>
 */
import fs from "node:fs";
import { symlinkDir } from "../symlink-dir.ts";

if (!fs.lstatSync("node_modules", { throwIfNoEntry: false })) {
  symlinkDir(process.argv[2], "node_modules");
}
