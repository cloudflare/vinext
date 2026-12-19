import path, { toSlash } from "pathslash";
import type { ResolvedConfig } from "vite";
import { parseProgram } from "../packages/vinext/src/plugins/ast-utils.js";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  canUseFontCssModule,
  createFontCssPlugin,
  createFontCssStore,
  devFontCssUrl,
  fontCssChunkOwner,
  relativeFontCssUrl,
  setFontCss,
} from "../packages/vinext/src/plugins/font-css.js";

// What Vite's `isFileLoadingAllowed` reads of a config in `server.fs.strict`
// mode, with `allow` as the only allowed directory.
function strictFsConfig(root: string, allow: string): ResolvedConfig {
  return {
    root,
    server: { fs: { strict: true, allow: [allow], deny: [] } },
    fsDenyGlob: () => false,
    safeModulePaths: new Set<string>(),
  } as unknown as ResolvedConfig;
}

type ResolveIdHandler = (
  this: { environment: { config: ResolvedConfig } },
  source: string,
) => string | null;
type LoadHandler = (this: unknown, id: string) => Promise<string | null>;

describe("vinext:font-css resolveId", () => {
  // A dev stylesheet request names the CSS module by its `/@fs/` URL.
  function resolve(root: string, owner: string, source: string) {
    const store = createFontCssStore();
    setFontCss(store, owner, "local", ["@font-face{}"]);
    const plugin = createFontCssPlugin(store);
    const config = strictFsConfig(root, root);
    (plugin.configResolved as (config: ResolvedConfig) => void)(config);
    const { handler } = plugin.resolveId as { handler: ResolveIdHandler };
    return handler.call({ environment: { config } }, source);
  }

  it("resolves a POSIX /@fs/ URL to its absolute path", () => {
    expect(
      resolve("/srv/app", "/srv/app/page.tsx", "/@fs/srv/app/page.tsx.__vinext_font.css?direct"),
    ).toBe("/srv/app/page.tsx.__vinext_font.css?direct");
  });

  it("resolves a Windows /@fs/ URL to its drive path", () => {
    expect(
      resolve("C:/app", "C:/app/page.tsx", "/@fs/C:/app/page.tsx.__vinext_font.css?direct"),
    ).toBe("C:/app/page.tsx.__vinext_font.css?direct");
  });
});

describe("vinext:font-css server.fs boundary", () => {
  // Real files on disk: an owner inside the allowed directory, and one beside
  // it, outside it. Neither has recorded CSS, as before the RSC environment
  // transforms an owner in dev.
  const repoRoot = toSlash(path.resolve(import.meta.dirname, ".."));
  const appRoot = `${repoRoot}/tests/fixtures/app-basic`;
  const allowedOwner = `${appRoot}/middleware.ts`;
  const outsideOwner = `${repoRoot}/package.json`;

  function setup() {
    const plugin = createFontCssPlugin(createFontCssStore());
    const config = strictFsConfig(appRoot, appRoot);
    (plugin.configResolved as (config: ResolvedConfig) => void)(config);
    const environment = { name: "client", config };
    return {
      resolve: (source: string) =>
        (plugin.resolveId as { handler: ResolveIdHandler }).handler.call({ environment }, source),
      load: (id: string) =>
        (plugin.load as { handler: LoadHandler }).handler.call(
          { addWatchFile() {}, environment },
          id,
        ),
    };
  }

  it("resolves an allowed owner before its CSS is recorded", async () => {
    const { resolve, load } = setup();
    expect(resolve(`/@fs${allowedOwner}.__vinext_font.css?direct`)).toBe(
      `${allowedOwner}.__vinext_font.css?direct`,
    );
    expect(await load(`${allowedOwner}.__vinext_font.css`)).toBe("");
  });

  it("refuses an existing file outside the allowed directories", async () => {
    const { resolve, load } = setup();
    expect(resolve(`/@fs${outsideOwner}.__vinext_font.css?direct`)).toBeNull();
    expect(resolve(`/@fs${outsideOwner}.__vinext_font.js`)).toBeNull();
    // Vite's own resolver still hands the `/@fs/` path to load.
    expect(await load(`${outsideOwner}.__vinext_font.css`)).toBeNull();
    expect(await load(`${outsideOwner}.__vinext_font.js`)).toBeNull();
  });
});

describe("vinext:font-css load", () => {
  it("serves an owner's Google rules before its local ones, whichever was recorded last", async () => {
    // As the runtime path orders them: getSSRFontStyles of next/font/google,
    // then of next/font/local.
    const store = createFontCssStore();
    const owner = "/srv/app/page.tsx";
    setFontCss(store, owner, "google", [".google-a{}"]);
    setFontCss(store, owner, "local", [".local{}"]);
    // A dev edit drops the Google call, then brings it back.
    setFontCss(store, owner, "google", []);
    setFontCss(store, owner, "google", [".google-b{}"]);
    const plugin = createFontCssPlugin(store);
    (plugin.configResolved as (config: { root: string }) => void)({ root: "/srv/app" });
    const { handler } = plugin.load as {
      handler: (this: unknown, id: string) => Promise<string | null>;
    };
    const css = await handler.call(
      {
        addWatchFile() {},
        environment: { name: "rsc", config: strictFsConfig("/srv/app", "/srv/app") },
      },
      `${owner}.__vinext_font.css`,
    );
    expect(css).toBe(".google-b{}\n.local{}");
  });
});

describe("vinext:font-css watchChange", () => {
  it("drops an edited owner's CSS, which its font plugins may not record again", async () => {
    // An edit that removes a module's last next/font import keeps the font
    // plugins' code-filtered transforms from running on it again.
    const store = createFontCssStore();
    setFontCss(store, "/srv/app/page.tsx", "google", [".google{}"]);
    setFontCss(store, "/srv/app/other.tsx", "local", [".local{}"]);
    const plugin = createFontCssPlugin(store);
    (plugin.watchChange as (id: string, change: { event: string }) => void)("/srv/app/page.tsx", {
      event: "update",
    });
    expect(store.has("/srv/app/page.tsx")).toBe(false);
    expect(store.has("/srv/app/other.tsx")).toBe(true);
  });
});

describe("vinext:font-css chunk", () => {
  type TransformHandler = (
    this: { environment: { name: string; mode: string }; emitFile: (file: unknown) => void },
    code: string,
    id: string,
  ) => void;

  function transform(store: ReturnType<typeof createFontCssStore>, name: string, mode: string) {
    const plugin = createFontCssPlugin(store);
    const emitted: unknown[] = [];
    const { handler } = plugin.transform as { handler: TransformHandler };
    return {
      emitted,
      run: (id: string) =>
        handler.call(
          { environment: { name, mode }, emitFile: (file) => emitted.push(file) },
          "cssModule: true",
          id,
        ),
    };
  }

  it("emits a build chunk for each owner that recorded font CSS", () => {
    // Its CSS gets a file of its own, which the font owner manifest names, so
    // a render links it whatever modules the server has run.
    const store = createFontCssStore();
    setFontCss(store, "/srv/app/layout.tsx", "local", [".local{}"]);
    const { emitted, run } = transform(store, "rsc", "build");
    run("/srv/app/layout.tsx?v=1");
    run("/srv/app/other.tsx");
    expect(emitted).toEqual([{ type: "chunk", id: "/srv/app/layout.tsx.__vinext_font.js" }]);
    expect(fontCssChunkOwner("/srv/app/layout.tsx.__vinext_font.js")).toBe("/srv/app/layout.tsx");
    expect(fontCssChunkOwner("/srv/app/layout.tsx")).toBeNull();
  });

  it("emits nothing in dev or outside the RSC environment", () => {
    const store = createFontCssStore();
    setFontCss(store, "/srv/app/layout.tsx", "local", [".local{}"]);
    for (const [name, mode] of [
      ["rsc", "dev"],
      ["ssr", "build"],
    ]) {
      const { emitted, run } = transform(store, name, mode);
      run("/srv/app/layout.tsx");
      expect(emitted).toEqual([]);
    }
  });

  it("imports the CSS module, with the characters of a path that could end its code's context escaped", async () => {
    const store = createFontCssStore();
    const owner = "/srv/app/</script>\u2028page.tsx";
    setFontCss(store, owner, "local", [".local{}"]);
    const plugin = createFontCssPlugin(store);
    (plugin.configResolved as (config: { root: string }) => void)({ root: "/srv/app" });
    const { handler } = plugin.load as {
      handler: (this: unknown, id: string) => Promise<string | null>;
    };
    const code = await handler.call(
      { environment: { name: "rsc", config: strictFsConfig("/srv/app", "/srv/app") } },
      `${owner}.__vinext_font.js`,
    );
    expect(code).not.toMatch(/<\/script>|\u2028/);
    expect(code).toBe(
      'import "/srv/app/\\u003C/script\\u003E\\u2028page.tsx.__vinext_font.css";\n',
    );
  });
});

describe("devFontCssUrl", () => {
  it("names a CSS module under the root by its path, and one outside it by /@fs/", () => {
    expect(devFontCssUrl("/srv/app", "/", "/srv/app/app/layout.tsx")).toBe(
      "/app/layout.tsx.__vinext_font.css",
    );
    expect(devFontCssUrl("/srv/app/", "/docs/", "/srv/app/app/layout.tsx")).toBe(
      "/docs/app/layout.tsx.__vinext_font.css",
    );
    expect(devFontCssUrl("/srv/app", "/", "/srv/shared/fonts.ts")).toBe(
      "/@fs/srv/shared/fonts.ts.__vinext_font.css",
    );
    expect(devFontCssUrl("C:/srv/app", "/", "D:/shared/fonts.ts")).toBe(
      "/@fs/D:/shared/fonts.ts.__vinext_font.css",
    );
  });

  // Vite decodes a request's URL, so a raw `%` would not decode.
  it("URI-encodes the path, as Vite decodes a request's URL", () => {
    const url = devFontCssUrl("/srv/app", "/", "/srv/app/app/(shop)/font%brand [id].tsx");
    expect(url).toBe("/app/(shop)/font%25brand%20%5Bid%5D.tsx.__vinext_font.css");
    expect(decodeURI(url)).toBe("/app/(shop)/font%brand [id].tsx.__vinext_font.css");
  });
});

describe("relativeFontCssUrl", () => {
  it("names a directory relative to the owner", () => {
    expect(relativeFontCssUrl("/srv/app/app/page.tsx", "/srv/app/.vinext/fonts")).toBe(
      "../.vinext/fonts",
    );
    expect(relativeFontCssUrl("/srv/app/page.tsx", "/srv/app/fonts")).toBe("./fonts");
    expect(relativeFontCssUrl("/srv/app/page.tsx", "/srv/app")).toBe(".");
  });

  describe("on Windows", () => {
    afterEach(() => {
      vi.doUnmock("pathslash");
      vi.resetModules();
    });

    async function windowsRelativeFontCssUrl() {
      vi.resetModules();
      vi.doMock("pathslash", async (importOriginal) => {
        const actual = await importOriginal<typeof import("pathslash")>();
        return { ...actual, default: actual.win32 };
      });
      const mod = await import("../packages/vinext/src/plugins/font-css.js");
      return mod.relativeFontCssUrl;
    }

    it("names a directory on the owner's drive relative to the owner", async () => {
      const relative = await windowsRelativeFontCssUrl();
      expect(relative("C:/repo/app/page.tsx", "C:/repo/.vinext/fonts")).toBe("../.vinext/fonts");
    });

    it("names a directory on another drive by its absolute path", async () => {
      // path.relative gives the drive path itself; prefixing it with `./`
      // would make Vite look for the files beneath the owner.
      const relative = await windowsRelativeFontCssUrl();
      expect(relative("D:/app/page.tsx", "C:/repo/.vinext/fonts")).toBe("C:/repo/.vinext/fonts");
    });
  });
});

describe("canUseFontCssModule", () => {
  // As the font transforms pass it: the module's parsed program.
  const canUse = (environmentName: string | undefined, code: string) =>
    canUseFontCssModule(environmentName, parseProgram(code, { lang: "tsx" }));

  it("accepts server modules of the RSC environment", () => {
    expect(canUse("rsc", 'import x from "next/font/local";')).toBe(true);
    expect(canUse("rsc", '/* "use client" */ const a = "use client";')).toBe(true);
  });

  it("rejects other environments", () => {
    expect(canUse("ssr", "const a = 1;")).toBe(false);
    expect(canUse(undefined, "const a = 1;")).toBe(false);
  });

  it('rejects modules that open with "use client" after whitespace and comments', () => {
    expect(canUse("rsc", '"use client";')).toBe(false);
    expect(canUse("rsc", "\n// note\n/* a\n * b */ 'use client'\n")).toBe(false);
    expect(canUse("rsc", '#!/usr/bin/env node\n"use client";')).toBe(false);
  });

  it('rejects a "use client" directive after other directives', () => {
    // @vitejs/plugin-rsc reads every directive of the prologue.
    expect(canUse("rsc", '"use strict"; "use client";')).toBe(false);
    expect(canUse("rsc", "'use strict'\n// note\n\"use client\"\nexport {};")).toBe(false);
    expect(canUse("rsc", '"use strict"; /* a */ "use client"')).toBe(false);
    expect(canUse("rsc", '"use strict" "use client"')).toBe(false);
    // U+2028 and U+2029 end a line comment and a directive too.
    expect(canUse("rsc", '"use strict" // a\u2029"use client"')).toBe(false);
    expect(canUse("rsc", '"use strict"\u2028"use client"')).toBe(false);
    // A line continuation in an earlier directive, CRLF included.
    expect(canUse("rsc", '"x\\\r\ny";\n"use client"')).toBe(false);
  });

  it('accepts "use client" outside the directive prologue', () => {
    expect(canUse("rsc", '"use strict"; const a = "use client";')).toBe(true);
    expect(canUse("rsc", '"use client" + suffix;')).toBe(true);
    // A line break doesn't end an expression the next line continues.
    expect(canUse("rsc", '"use client"\n+ "";')).toBe(true);
  });
});
