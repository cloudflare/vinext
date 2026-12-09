import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vite-plus/test";
import {
  collectConfigSources,
  compileConfigSource,
  matchConfigPattern,
  precompiledConfigSourcesCode,
  seedCompiledConfigSources,
  type PrecompiledConfigSource,
} from "../packages/vinext/src/config/config-source.js";
import { resolveNextConfig } from "../packages/vinext/src/config/next-config.js";
import { createValidFileMatcher } from "../packages/vinext/src/routing/file-matcher.js";
import {
  generateAppRequestRscEntry,
  generateRscEntry,
} from "../packages/vinext/src/entries/app-rsc-entry.js";
import {
  generatePagesRequestEntry,
  generateServerEntry,
} from "../packages/vinext/src/entries/pages-server-entry.js";

// Generated entries embed the config sources compiled at build time, so a
// cold isolate does not tokenize and compile every rule on its first request
// (cloudflare/vinext#389). Next.js does the same with the `regex` it writes
// to routes-manifest.json.

function evaluate(code: string): PrecompiledConfigSource[] {
  return vm.runInThisContext(`(${code})`) as PrecompiledConfigSource[];
}

const SOURCES = [
  "/old/:path*",
  "/:locale(en|es|pt-br|zh-cn)?/security",
  "/docs/:slug([a-z0-9/]+)",
  "/blog/:year(\\d{4})/:slug",
  "/files/(.*)\\.pdf",
  "/café/:rest+",
  "/a\\/b/:id?",
  "/:path((?!api/).*)",
];

describe("precompiled config sources", () => {
  it("writes each source as a regex literal equal to the runtime compile", () => {
    const entries = evaluate(precompiledConfigSourcesCode(SOURCES));
    expect(entries.map(([source]) => source)).toEqual(SOURCES);
    for (const [source, re, keys] of entries) {
      const runtime = compileConfigSource(source);
      expect(runtime, source).not.toBeNull();
      expect(re.source, source).toBe(runtime!.re.source);
      expect(re.flags, source).toBe(runtime!.re.flags);
      expect(keys, source).toEqual(runtime!.keys);
    }
  });

  it("leaves out sources that do not compile", () => {
    expect(evaluate(precompiledConfigSourcesCode(["/ok", "/broken/:("]))).toHaveLength(1);
  });

  it("makes the matcher use the seeded regex", () => {
    const source = "/seeded-only/:id";
    // A regex that differs from what the source compiles to proves the
    // matcher read the seed rather than compiling the source itself.
    seedCompiledConfigSources([
      [
        source,
        /^\/seeded\/(\d+)$/i,
        [{ name: "id", prefix: "/", suffix: "", pattern: "\\d+", modifier: "" }],
      ],
    ]);
    expect(matchConfigPattern("/seeded/42", source)).toEqual({ id: "42" });
    expect(matchConfigPattern("/seeded-only/42", source)).toBeNull();
  });

  it("collects each distinct source from redirects, rewrites and headers", () => {
    expect(
      collectConfigSources({
        redirects: [{ source: "/a" }, { source: "/b" }],
        rewrites: {
          beforeFiles: [{ source: "/a" }],
          afterFiles: [{ source: "/c" }],
          fallback: [{ source: "/d" }],
        },
        headers: [{ source: "/e" }],
      }),
    ).toEqual(["/a", "/b", "/c", "/d", "/e"]);
    expect(collectConfigSources(undefined)).toEqual([]);
  });
});

describe("generated entries seed the compiled sources", () => {
  const rules = {
    redirects: [{ source: "/old/:path*", destination: "/new/:path*", permanent: true }],
    rewrites: {
      beforeFiles: [],
      afterFiles: [{ source: "/docs/:slug", destination: "/d/:slug" }],
      fallback: [],
    },
    headers: [{ source: "/:locale(en|sv)?/about", headers: [{ key: "x-a", value: "1" }] }],
  };
  const seed = /^__seedCompiledConfigSources\((.+)\);$/m;
  const expectSeed = (code: string) => {
    expect(code).toContain("seedCompiledConfigSources as __seedCompiledConfigSources");
    const literal = code.match(seed)?.[1];
    const embedded =
      literal === "__precompiledConfigSources"
        ? code.match(/^export const __precompiledConfigSources = (.+);$/m)?.[1]
        : literal;
    expect(evaluate(embedded!).map(([source]) => source)).toEqual([
      "/old/:path*",
      "/docs/:slug",
      "/:locale(en|sv)?/about",
    ]);
  };

  it("in both App Router stages", () => {
    const config = { ...rules, hasPagesDir: false } as never;
    expectSeed(generateRscEntry("/tmp/test/app", [], null, [], null, "", false, config));
    expectSeed(generateAppRequestRscEntry("/tmp/test/app", [], null, [], null, "", false, config));
  });

  it("emits nothing without rules", () => {
    expect(generateRscEntry("/tmp/test/app", [], null, [], null, "", false)).not.toContain(
      "__seedCompiledConfigSources",
    );
  });

  it("in the Pages Router entries, exported for the Node server", async () => {
    const pagesDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-precompiled-sources-"));
    try {
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function P() { return null }",
      );
      const config = await resolveNextConfig({
        redirects: () => rules.redirects,
        rewrites: () => rules.rewrites,
        headers: () => rules.headers,
      } as never);
      const server = await generateServerEntry(
        pagesDir,
        config,
        createValidFileMatcher(),
        null,
        null,
      );
      expectSeed(server);
      expect(server).toMatch(/^export const __precompiledConfigSources = /m);
      expectSeed(
        await generatePagesRequestEntry(pagesDir, config, createValidFileMatcher(), null, null),
      );
    } finally {
      fs.rmSync(pagesDir, { force: true, recursive: true });
    }
  });
});
