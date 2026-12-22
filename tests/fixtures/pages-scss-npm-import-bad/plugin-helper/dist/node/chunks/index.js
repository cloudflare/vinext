// A bundled helper of a user's own CSS tooling, at a `dist/node/chunks/` path
// like Vite's, with functions named like Vite's `@import` readers (`load` for
// postcss-import, `read` for Lightning CSS). Its failed reads aren't an
// unresolved `@import`, so they must keep their message. Kept in a directory
// Git ignores by default (`dist/`), so it is added with `git add -f`.
"use strict";

const { readFileSync } = require("node:fs");
const { readFile } = require("node:fs/promises");

exports.load = async function load(file) {
  // Awaited, so this frame is on the read error's async stack.
  return await readFile(file, "utf-8");
};

exports.read = function read(file) {
  return readFileSync(file, "utf-8");
};
