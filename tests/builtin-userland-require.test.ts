import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  createBuiltinUserlandRequirePlugin,
  resolveBuiltinUserlandSpecifier,
} from "../packages/vinext/src/plugins/builtin-userland-require.js";

// #720: `tr46` (via whatwg-url, used by most database and HTTP clients) calls
// `require("punycode/")` to load the npm package instead of the deprecated
// builtin. The Cloudflare plugin excludes every builtin from the server
// optimizers, and Vite's exclude matching covers subpaths, so the optimizer
// kept the call external and the Worker failed to load it.
describe("builtin-named userland requires in server dep optimizers (#720)", () => {
  let fixtureRoot = "";
  let importer = "";
  let punycodeEntry = "";
  let stringDecoderEntry = "";

  beforeAll(async () => {
    fixtureRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "vinext-720-")));
    const nodeModules = path.join(fixtureRoot, "node_modules");
    const userPackage = path.join(nodeModules, "tr46-like");
    punycodeEntry = path.join(nodeModules, "punycode/punycode.js");
    stringDecoderEntry = path.join(nodeModules, "string_decoder/lib/string_decoder.js");
    importer = path.join(userPackage, "index.js");
    await fs.mkdir(path.dirname(punycodeEntry), { recursive: true });
    await fs.mkdir(path.dirname(stringDecoderEntry), { recursive: true });
    await fs.mkdir(userPackage, { recursive: true });
    await fs.writeFile(
      path.join(nodeModules, "punycode/package.json"),
      JSON.stringify({ name: "punycode", main: "punycode.js" }),
    );
    await fs.writeFile(punycodeEntry, "module.exports = { userland: true };\n");
    await fs.writeFile(
      path.join(nodeModules, "string_decoder/package.json"),
      JSON.stringify({ name: "string_decoder", main: "lib/string_decoder.js" }),
    );
    await fs.writeFile(stringDecoderEntry, "module.exports = {};\n");
    await fs.writeFile(importer, 'module.exports = require("punycode/");\n');
  });

  afterAll(async () => {
    if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true });
  });

  it("resolves a trailing-slash builtin name to the installed package, like Node", () => {
    expect(resolveBuiltinUserlandSpecifier("punycode/", importer)).toBe(punycodeEntry);
    expect(resolveBuiltinUserlandSpecifier("string_decoder/", importer)).toBe(stringDecoderEntry);
  });

  it("leaves real builtin requests and non-builtin names to the optimizer", () => {
    expect(resolveBuiltinUserlandSpecifier("punycode", importer)).toBeNull();
    expect(resolveBuiltinUserlandSpecifier("node:punycode/", importer)).toBeNull();
    expect(resolveBuiltinUserlandSpecifier("tr46-like/", importer)).toBeNull();
    expect(resolveBuiltinUserlandSpecifier("stream/web/", importer)).toBeNull();
    expect(resolveBuiltinUserlandSpecifier("punycode/", undefined)).toBeNull();
  });

  it("keeps the default behavior when the package is not installed", () => {
    expect(resolveBuiltinUserlandSpecifier("buffer/", importer)).toBeNull();
  });

  it("runs the same resolution from the optimizer plugin hook", () => {
    const plugin = createBuiltinUserlandRequirePlugin();
    const resolveId = plugin.resolveId as {
      filter: { id: RegExp };
      handler: (id: string, importer: string | undefined) => string | null;
    };
    expect(resolveId.filter.id.test("punycode/")).toBe(true);
    expect(resolveId.filter.id.test("worker_threads/")).toBe(true);
    expect(resolveId.filter.id.test("punycode")).toBe(false);
    expect(resolveId.filter.id.test("./punycode/")).toBe(false);
    expect(resolveId.handler("punycode/", importer)).toBe(punycodeEntry);
  });
});
