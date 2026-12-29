// Ported from Next.js: test/e2e/turbopack-import-with-type/index.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/turbopack-import-with-type/index.test.ts
//
// Next.js (Turbopack) gives `import x from "./file" with { type: "text" }` the
// file as a string, and, with `experimental.turbopackImportTypeBytes`,
// `with { type: "bytes" }` the file as a Uint8Array. A JS file imported this
// way is read, never executed. The attribute decides the module type, so the
// same file imported with different attributes yields distinct modules, and
// it wins over `turbopack.rules` for that import.
import fs from "node:fs";
import path from "node:path";
import type { Server } from "node:http";
import { createBuilder, createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createImportTypeAttributesPlugin } from "../packages/vinext/src/plugins/import-type-attributes.js";
import { createIsolatedFixture, removeIsolatedFixtureSync, testCacheDir } from "./helpers.js";

const VIRTUAL_PREFIX = "\0vinext-import-type:";
const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-import-with-type");

const jsContent = `export const nope = 'nope'

throw new Error('please dont execute me')
`;

const expected = {
  text: {
    typeofString: true,
    length: 12,
    content: "hello world\n",
  },
  jsAsText: {
    typeofString: true,
    content: jsContent,
  },
  bytes: {
    instanceofUint8Array: true,
    length: 18,
    content: "this is some data\n",
  },
  jsAsBytes: {
    instanceofUint8Array: true,
    content: jsContent,
  },
  configuredAsJsAsBytes: {
    instanceofUint8Array: true,
    content: "throw new Error('this file is configured as ecmascript but imported as bytes')\n",
  },
  json: {
    typeofObject: true,
    content: { hello: "world" },
  },
  jsonWithoutAttribute: { hello: "world" },
  jsonAsText: {
    typeofString: true,
    content: '{ "hello": "world" }\n',
  },
};

// Not in the Next.js test: re-exports, an extensionless importer, attribute
// clauses with comments, escapes or a string attribute before `type`, and a
// dynamic import() with the attribute, which Turbopack ignores.
const expectedForms = {
  reexportedText: "hello world\n",
  reexportedBytes: { instanceofUint8Array: true, content: "this is some data\n" },
  extensionlessText: "hello world\n",
  assertedText: "hello world\n",
  assertedBytes: { instanceofUint8Array: true, content: "this is some data\n" },
  commentedText: "hello world\n",
  escapedText: "hello world\n",
  afterStringAttributeText: "hello world\n",
  queryBytes: { content: "this is some data\n", distinctModules: true },
  dynamicText: "executed as JavaScript",
};

// Not in the Next.js test: a client component, rendered in the SSR
// environment and bundled for the browser.
// Not in the Next.js test: a dependency whose own imports carry a type
// attribute, aliased to a checked-in package and listed in
// `optimizeDeps.include`, so dev pre-bundles it with Vite's optimizer.
function dependencyConfig(root: string) {
  return {
    resolve: { alias: { "text-attr-dep": path.join(root, "deps/text-attr-dep/index.js") } },
    optimizeDeps: { include: ["text-attr-dep"] },
  };
}

const dependencySource = fs.readFileSync(
  path.join(FIXTURE_DIR, "deps/text-attr-dep/run.js"),
  "utf8",
);

async function expectClientPage(baseUrl: string): Promise<void> {
  const res = await fetch(`${baseUrl}/client`);
  const html = await res.text();
  expect(res.status, html.slice(0, 2000)).toBe(200);
  expect(html).toContain('<p id="client-text">hello world\n</p>');
  expect(html).toContain('<p id="client-bytes">this is some data\n</p>');
  expect(html).toContain('<p id="dep-text">hello from a dependency\n</p>');
  expect(html).toContain(`<p id="dep-source">${dependencySource.replaceAll('"', "&quot;")}</p>`);
}

function transformedCode(result: unknown): string | null {
  if (!result || typeof result !== "object" || !("code" in result)) return null;
  return typeof result.code === "string" ? result.code : null;
}

async function expectForms(baseUrl: string): Promise<void> {
  const res = await fetch(`${baseUrl}/api/forms`);
  const body = await res.text();
  expect(res.status, body.slice(0, 2000)).toBe(200);
  expect(JSON.parse(body)).toEqual(expectedForms);
}

describe("import with { type: 'text' | 'bytes' | 'json' }", () => {
  describe("dev", () => {
    let root = "";
    let server: ViteDevServer | undefined;
    let baseUrl = "";

    beforeAll(async () => {
      root = await createIsolatedFixture(FIXTURE_DIR, "vinext-import-with-type-dev-");
      server = await createServer({
        root,
        cacheDir: testCacheDir(root),
        configFile: false,
        plugins: [
          vinext({ appDir: root }),
          // A plugin that maps an installed bare package (one the app never
          // imports) to another file.
          {
            name: "test:remap-bare-package",
            enforce: "pre",
            resolveId(id) {
              return id === "msw" ? path.join(root, "app/api/data.txt") : null;
            },
          },
        ],
        ...dependencyConfig(root),
        server: { host: "127.0.0.1", port: 0 },
        logLevel: "silent",
      });
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address !== "object") throw new Error("The server is not listening");
      baseUrl = `http://127.0.0.1:${address.port}`;
    }, 120_000);

    afterAll(async () => {
      await server?.close();
      if (root) removeIsolatedFixtureSync(root);
    });

    it("supports import with type: text, type: bytes, and type: json", async () => {
      const res = await fetch(`${baseUrl}/api`);
      const body = await res.text();
      expect(res.status, body.slice(0, 2000)).toBe(200);
      expect(JSON.parse(body)).toEqual(expected);
    }, 60_000);

    it("supports re-exports and attribute clause variants, and ignores the attribute on import()", async () => {
      await expectForms(baseUrl);
    }, 60_000);

    it("supports type: text and type: bytes in client components", async () => {
      await expectClientPage(baseUrl);
    }, 60_000);

    // Turbopack clears the resolve extensions for imports with a type
    // attribute (turbopack-resolve/src/ecmascript.rs), so `./payload` doesn't
    // find `payload.js`, though an import without the attribute does.
    // The specifier the dev server's plugin writes for an import with a type
    // attribute: its marker holds a key of that plugin instance's own.
    function markedSpecifier(specifier: string): string {
      const plugin = server!.environments.rsc
        .getTopLevelConfig()
        .plugins.find((p) => p.name === "vinext:import-type-attributes");
      const hook = plugin?.transform;
      if (!hook || typeof hook !== "object") throw new Error("Expected an object transform hook");
      const code = `import t from ${JSON.stringify(specifier)} with { type: "text" };\n`;
      const result = hook.handler.call({} as never, code, "/app/page.js", {} as never);
      const output = transformedCode(result) ?? "";
      const match = /"([^"]*[?&]vinext-import-type-[0-9a-f]+=text)"/.exec(output);
      if (!match) throw new Error(`No marked specifier in:\n${output}`);
      return match[1];
    }

    it("resolves imports with a type attribute without extension inference", async () => {
      const container = server!.environments.rsc.pluginContainer;
      const importer = path.join(root, "app/api/forms/route.js");
      const plain = await container.resolveId("./payload", importer);
      expect(plain?.id).toMatch(/\/app\/api\/forms\/payload\.js$/);
      await expect(container.resolveId(markedSpecifier("./payload"), importer)).rejects.toThrow(
        /Could not resolve "\.\/payload" imported with \{ type: "text" \}/,
      );
      const exact = await container.resolveId(markedSpecifier("./payload.js"), importer);
      expect(exact?.id).toMatch(/^\0vinext-import-type:.*\/app\/api\/forms\/payload\.js~:text$/);
    }, 60_000);

    // A bare package resolves to its own entry file, as in a build and in
    // Turbopack, never to the dependency optimizer's pre-bundle, which may not
    // be written yet and holds generated code.
    it("reads a bare package's entry file, not its pre-bundle", async () => {
      const container = server!.environments.client.pluginContainer;
      const importer = path.join(root, "app/client/text-view.tsx");
      const entry = fs.realpathSync(path.join(root, "node_modules/react/index.js"));
      const resolved = await container.resolveId(markedSpecifier("react"), importer);
      expect(resolved?.id).toBe(`${VIRTUAL_PREFIX}${entry}~:text`);
      const loaded = await container.load(resolved!.id);
      const code = typeof loaded === "string" ? loaded : (loaded?.code ?? "");
      expect(code).toBe(`export default ${JSON.stringify(fs.readFileSync(entry, "utf8"))};\n`);
    }, 60_000);

    // The app's resolve plugins still decide where a bare package goes.
    it("reads the file a plugin resolves a bare package to", async () => {
      const container = server!.environments.client.pluginContainer;
      const importer = path.join(root, "app/client/text-view.tsx");
      const resolved = await container.resolveId(markedSpecifier("msw"), importer);
      expect(resolved?.id).toBe(`${VIRTUAL_PREFIX}${path.join(root, "app/api/data.txt")}~:text`);
      const loaded = await container.load(resolved!.id);
      const code = typeof loaded === "string" ? loaded : (loaded?.code ?? "");
      expect(code).toBe(`export default "hello world\\n";\n`);
    }, 60_000);

    // Only specifiers the plugin's own transform wrote, and virtual ids its
    // resolveId made, are read: a client can't name a file to read.
    it("reads no file for a marker or virtual id a client writes", async () => {
      const outside = path.resolve(import.meta.dirname, "../package.json");
      for (const url of [
        "/app/api/some.js?vinext-import-type=text",
        `/@fs${outside}?vinext-import-type=text`,
        `/@id/__x00__vinext-import-type:${outside}:text`,
        `/@id/__x00__vinext-import-type:${outside}~:text?import`,
        `/@id/__x00__vinext-import-type:${path.join(root, "next.config.mjs")}:text`,
        `/@id/__x00__vinext-import-type:${path.join(root, "next.config.mjs")}~:text?import`,
      ]) {
        const body = await (await fetch(`${baseUrl}${url}`)).text();
        expect(body, url).not.toMatch(/export default "/);
      }
      // A file a server environment imports with a type attribute isn't
      // served to the client by its virtual id.
      const rscOnly = `${VIRTUAL_PREFIX}${fs.realpathSync(root)}/app/api/some.js~:text`;
      await fetch(`${baseUrl}/api`);
      const rscCode = await server!.environments.rsc.pluginContainer.load(rscOnly);
      expect(JSON.stringify(rscCode)).toContain("please dont execute me");
      const clientBody = await (
        await fetch(`${baseUrl}/@id/${rscOnly.replace("\0", "__x00__")}?import`)
      ).text();
      expect(clientBody).not.toMatch(/export default "/);
      // The JavaScript module runs as JavaScript.
      const some = await (await fetch(`${baseUrl}/app/api/some.js?vinext-import-type=text`)).text();
      expect(some).toMatch(/throw new Error\(["']please dont execute me["']\)/);
    }, 60_000);

    // Vite keys a pre-bundle on its optimizer plugins' names only, so the
    // name carries the bytes flag (on in this fixture).
    it("names the optimizer plugin after the bytes flag", () => {
      for (const name of ["client", "ssr", "rsc"]) {
        const plugins = server!.environments[name].config.optimizeDeps.rolldownOptions?.plugins;
        const names = (Array.isArray(plugins) ? plugins : [])
          .map((plugin) =>
            plugin && typeof plugin === "object" && "name" in plugin ? plugin.name : "",
          )
          .filter((pluginName) => String(pluginName).startsWith("vinext:import-type-attributes"));
        expect(names, name).toEqual(["vinext:import-type-attributes:optimize-deps:bytes"]);
      }
    });

    // Vite's optimizer bundles the dependency in its own Rolldown pipeline.
    it("pre-bundles a dependency's imports with a type attribute for the browser", async () => {
      const moduleCode = await (await fetch(`${baseUrl}/app/client/dep-view.tsx`)).text();
      const depUrl = /from\s*"([^"]*\/deps\/text-attr-dep\.js[^"]*)"/.exec(moduleCode)?.[1];
      expect(depUrl, moduleCode.slice(0, 2000)).toBeDefined();
      const depRes = await fetch(new URL(depUrl!, baseUrl));
      const depCode = await depRes.text();
      expect(depRes.status, depCode.slice(0, 2000)).toBe(200);
      expect(depCode).toContain(JSON.stringify("hello from a dependency\n"));
      expect(depCode).toContain(JSON.stringify(dependencySource));
    }, 60_000);

    it("serves type: text and type: bytes modules to the browser", async () => {
      const moduleRes = await fetch(`${baseUrl}/app/client/text-view.tsx`);
      const moduleCode = await moduleRes.text();
      expect(moduleRes.status, moduleCode.slice(0, 2000)).toBe(200);
      const urls = [...moduleCode.matchAll(/from\s*"([^"]*vinext-import-type[^"]*)"/g)].map(
        (match) => match[1],
      );
      expect(urls).toHaveLength(2);
      // The browser gets the dynamic import() without its options, so it
      // runs the module instead of rejecting the unsupported type.
      expect(moduleCode).toMatch(/import\("[^"]*\/app\/client\/dynamic-client\.js[^"]*"\)/);
      expect(moduleCode).not.toMatch(/with:\s*\{\s*type/);
      const [textCode, bytesCode] = await Promise.all(
        urls.map(async (url) => (await fetch(new URL(url, baseUrl))).text()),
      );
      expect(textCode).toContain('export default "hello world\\n";');
      expect(bytesCode).toContain("Uint8Array.from(atob(");
    }, 60_000);

    it("serves a module worker's type: text and type: bytes imports", async () => {
      const res = await fetch(`${baseUrl}/app/client/text-worker.js?worker_file&type=module`);
      const code = await res.text();
      expect(res.status, code.slice(0, 2000)).toBe(200);
      const urls = [...code.matchAll(/from\s*"([^"]*vinext-import-type[^"]*)"/g)].map(
        (match) => match[1],
      );
      expect(urls, code.slice(0, 2000)).toHaveLength(2);
      const [textCode, bytesCode] = await Promise.all(
        urls.map(async (url) => (await fetch(new URL(url, baseUrl))).text()),
      );
      expect(textCode).toContain('export default "this is some data\\n";');
      expect(bytesCode).toContain("Uint8Array.from(atob(");
    }, 60_000);
  });

  describe("production build", () => {
    let root = "";
    let server: Server | undefined;
    let baseUrl = "";
    let buildError: unknown;

    beforeAll(async () => {
      root = await createIsolatedFixture(FIXTURE_DIR, "vinext-import-with-type-prod-");
      try {
        const builder = await createBuilder({
          root,
          cacheDir: testCacheDir(root),
          configFile: false,
          plugins: [vinext({ appDir: root })],
          ...dependencyConfig(root),
          logLevel: "silent",
        });
        await builder.buildApp();
      } catch (error) {
        buildError = error;
        return;
      }
      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      ({ server } = await startProdServer({
        port: 0,
        host: "127.0.0.1",
        outDir: path.join(root, "dist"),
        noCompression: true,
      }));
      const address = server.address();
      if (!address || typeof address !== "object") throw new Error("The server is not listening");
      baseUrl = `http://127.0.0.1:${address.port}`;
    }, 180_000);

    afterAll(() => {
      server?.close();
      if (root) removeIsolatedFixtureSync(root);
    });

    it("builds and supports import with type: text, type: bytes, and type: json", async () => {
      expect(buildError, String((buildError as Error | undefined)?.message ?? "")).toBeUndefined();
      const res = await fetch(`${baseUrl}/api`);
      const body = await res.text();
      expect(res.status, body.slice(0, 2000)).toBe(200);
      expect(JSON.parse(body)).toEqual(expected);
    }, 60_000);

    it("supports re-exports and attribute clause variants, and ignores the attribute on import()", async () => {
      await expectForms(baseUrl);
    }, 60_000);

    it("supports type: text and type: bytes in client components", async () => {
      await expectClientPage(baseUrl);
    }, 60_000);

    // Not in the Next.js test: Vite bundles a module worker with its own
    // plugins (`worker.plugins`), apart from the client build.
    it("supports type: text and type: bytes in module workers", () => {
      expect(buildError, String((buildError as Error | undefined)?.message ?? "")).toBeUndefined();
      const workersDir = path.join(root, "dist/client/_next/static/workers");
      const workers = fs.readdirSync(workersDir).filter((file) => file.endsWith(".js"));
      expect(workers).toHaveLength(1);
      // data.bin as text, and data.txt as bytes.
      const code = fs.readFileSync(path.join(workersDir, workers[0]), "utf8");
      expect(code).toContain("this is some data\n");
      expect(code).toContain(Buffer.from("hello world\n").toString("base64"));
      expect(code).toContain("Uint8Array.from(atob(");
    });
  });

  describe("transform", () => {
    function transformHook() {
      const hook = createImportTypeAttributesPlugin(() => false).transform;
      if (!hook || typeof hook !== "object") throw new Error("Expected an object transform hook");
      return hook;
    }

    // Runs the hook as Vite does: only when its native code filter matches.
    // The marker's key is random per plugin instance; it reads as
    // `vinext-import-type=` here.
    function transform(code: string, bytesEnabled: boolean, id = "/app/page.js") {
      const plugin = createImportTypeAttributesPlugin(() => bytesEnabled);
      const hook = plugin.transform;
      if (!hook || typeof hook !== "object") throw new Error("Expected an object transform hook");
      const codeFilter = hook.filter?.code;
      if (!(codeFilter instanceof RegExp)) throw new Error("Expected a code filter");
      if (!codeFilter.test(code)) return null;
      const result = hook.handler.call({} as never, code, id, {} as never);
      const output = transformedCode(result);
      return output && output.replace(/vinext-import-type-[0-9a-f]{16}=/g, "vinext-import-type=");
    }

    it("leaves type: bytes imports alone without the flag, as Next.js does", () => {
      const code = `import b from "./data.bin" with { type: "bytes" };\nexport default b;\n`;
      expect(transform(code, false)).toBeNull();
      expect(transform(code, true)).toBe(
        `import b from "./data.bin?vinext-import-type=bytes";\nexport default b;\n`,
      );
    });

    it("leaves code without an import attribute alone", () => {
      expect(transform(`export const node = { type: "text", value: "hi" };\n`, true)).toBeNull();
    });

    it("always handles type: text imports", () => {
      const code = `import t from "./data.txt" with { type: "text" };\nexport default t;\n`;
      expect(transform(code, false)).toBe(
        `import t from "./data.txt?vinext-import-type=text";\nexport default t;\n`,
      );
    });

    it("handles escapes and string attributes before type", () => {
      for (const clause of [
        String.raw`{ "ty\u0070e": "text" }`,
        String.raw`{ ty\u0070e: "text" }`,
        String.raw`{ type: "te\x78t" }`,
        String.raw`{ type: "\u{74}ext" }`,
        `{ note: "}", type: "text" }`,
        `{ note: '"', /* } */ type: 'text' }`,
      ]) {
        const code = `import t from "./data.txt" with ${clause};\nexport default t;\n`;
        expect(transform(code, false), clause).toBe(
          `import t from "./data.txt?vinext-import-type=text";\nexport default t;\n`,
        );
      }
    });

    it("handles // comments ended by any ECMAScript line terminator", () => {
      for (const terminator of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
        const code = `import t from "./data.txt" with { // note${terminator}type: "text" };\nexport default t;\n`;
        expect(transform(code, false), JSON.stringify(terminator)).toBe(
          `import t from "./data.txt?vinext-import-type=text";\nexport default t;\n`,
        );
      }
    });

    // Turbopack's ResourcePathHasNoExtension: a file name with a `.` anywhere,
    // a dotfile included, has an extension.
    it("runs on script and extensionless modules, but not on dotfiles", () => {
      const ids = transformHook().filter?.id;
      if (!Array.isArray(ids)) throw new Error("Expected an id filter list");
      const matches = (id: string) => ids.some((re) => re instanceof RegExp && re.test(id));
      for (const id of [
        "/app/page.js",
        "/app/route.ts",
        "/app/extensionless",
        "/app/dir.d/extensionless",
        "/app/extensionless?v=1.2",
        "/app/extensionless#a.b",
      ]) {
        expect(matches(id), id).toBe(true);
      }
      // Only the path counts, not a `/` in the query or fragment.
      for (const id of [
        "/app/data.txt",
        "/app/.data.txt",
        "/app/style.css",
        "/app/.route",
        "/app/.route?url=/extensionless",
        "/app/style.css?x=/foo",
        "/app/style.css#/foo",
      ]) {
        expect(matches(id), id).toBe(false);
      }
    });

    // Turbopack parses an extensionless module with JSX on, as a `.js` one.
    it("rewrites imports in an extensionless module that holds JSX", () => {
      const code = `import t from "./data.txt" with { type: "text" };\nexport const View = () => <p>{t}</p>;\n`;
      expect(transform(code, false, "/app/extensionless")).toBe(
        `import t from "./data.txt?vinext-import-type=text";\nexport const View = () => <p>{t}</p>;\n`,
      );
    });

    // SWC, which Turbopack parses with, reads a legacy `assert` clause into the
    // same attributes as `with`.
    it("rewrites imports and re-exports with a legacy assert clause", () => {
      for (const [statement, expected] of [
        [
          `import t from "./data.txt" assert { type: "text" };`,
          `import t from "./data.txt?vinext-import-type=text";`,
        ],
        [
          `export { default } from "./data.bin" assert /* , */ { type: "bytes" };`,
          `export { default } from "./data.bin?vinext-import-type=bytes";`,
        ],
      ]) {
        expect(transform(`${statement}\n`, true), statement).toBe(`${expected}\n`);
      }
    });

    it("leaves data URI sources alone", () => {
      for (const statement of [
        `import t from "data:text/plain,hi" with { type: "text" };`,
        `export { default } from "data:text/plain,hi" with { type: "text" };`,
        `export const later = () => import("data:text/javascript,export default 1", { with: { type: "text" } });`,
        `export const later = () => import(("data:text/plain,hi"), { with: { type: "bytes" } });`,
        'export const later = () => import(`DATA:text/plain,hi`, { with: { type: "text" } });',
      ]) {
        expect(transform(`${statement}\n`, true), statement).toBeNull();
      }
    });

    // Turbopack loads a dynamic import() as JavaScript and emits it with its
    // first argument only (EsmAsyncAssetReferenceCodeGen).
    it("drops type: text and type: bytes options from dynamic import(), as Turbopack does", () => {
      for (const type of ["text", "bytes"]) {
        for (const bytesEnabled of [false, true]) {
          const code = `export const later = () => import("./data.txt", { with: { type: "${type}" } });\n`;
          expect(transform(code, bytesEnabled), `${type} ${bytesEnabled}`).toBe(
            `export const later = () => import("./data.txt");\n`,
          );
        }
      }
      // Only the options argument goes: the source stays as written, with its
      // parentheses, a sequence's grouping and its comments (`@vite-ignore`),
      // and comments around the options are kept.
      for (const [call, expected] of [
        [`import("./x", ({ with: { type: "text" } }))`, `import("./x")`],
        [`import(("./x"), { with: { type: "text" } })`, `import(("./x"))`],
        [`import("./x", /* , */ { with: { type: "text" } },)`, `import("./x" /* , */)`],
        [`import((mark(), "./x"), { with: { type: "text" } })`, `import((mark(), "./x"))`],
        [
          `import(/* @vite-ignore */ url, { with: { type: "text" } })`,
          `import(/* @vite-ignore */ url)`,
        ],
        // Between the source and the comma, comments stay where they are,
        // before the removed range, and aren't repeated.
        [
          `import(url /* @vite-ignore */, { with: { type: "text" } })`,
          `import(url /* @vite-ignore */)`,
        ],
        [
          `import((url /* a */) /* b */, /* c */ { with: { type: "text" } })`,
          `import((url /* a */) /* b */ /* c */)`,
        ],
        [
          `import(url, /* @vite-ignore */ { with: { type: "text" } })`,
          `import(url /* @vite-ignore */)`,
        ],
        [`import(url, { with: { type: "text" } } // note\n)`, `import(url // note\n)`],
        // An import nested in the source is handled on its own.
        [
          `import((await import("./name.js", { with: { type: "text" } })).default, { with: { type: "text" } })`,
          `import((await import("./name.js")).default)`,
        ],
      ]) {
        expect(transform(`export const later = async () => ${call};\n`, false), call).toBe(
          `export const later = async () => ${expected};\n`,
        );
      }
      // The code filter lets through options it can't delimit: nested
      // objects, divisions and template literals before the type, a
      // parenthesised `with` value and a computed `with` key.
      for (const call of [
        `import("./x", { with: { metadata: {}, type: "text" } })`,
        `import("./x", { with: { metadata: { nested: { deep: 1 } }, type: "bytes" } })`,
        `import("./x", { with: { note: \`\${a}}\`, ratio: 1 / 2, type: "text" } })`,
        `import("./x", { with: ({ type: "text" }) })`,
        `import("./x", { ["with"]: { type: "text" } })`,
        `import("./x", { "with" /* } */ : { other: {}, type: "text" } })`,
      ]) {
        expect(transform(`export const later = () => ${call};\n`, false), call).toBe(
          `export const later = () => import("./x");\n`,
        );
      }
      // TypeScript wrappers around the options, the attributes or the type
      // are erased before Turbopack sees the call.
      for (const call of [
        `import("./x", { with: { type: "text" } } as ImportCallOptions)`,
        `import("./x", ({ with: { type: "text" } } satisfies ImportCallOptions))`,
        `import("./x", <ImportCallOptions>{ with: { type: "text" } })`,
        `import("./x", { with: { type: "text" as const } as const }!)`,
      ]) {
        expect(
          transform(`export const later = () => ${call};\n`, false, "/app/page.ts"),
          call,
        ).toBe(`export const later = () => import("./x");\n`);
      }
      // The last of duplicate properties wins, as in JavaScript.
      for (const call of [
        `import("./x", { with: { type: "json", type: "text" } })`,
        `import("./x", { with: { type: "json" }, with: { type: "bytes" } })`,
      ]) {
        expect(transform(`export const later = () => ${call};\n`, false), call).toBe(
          `export const later = () => import("./x");\n`,
        );
      }
      // Other types are left to the runtime, as is a type a later property
      // overrides or may override (a spread or a computed key).
      for (const call of [
        `import("./a.json", { with: { type: "json" } })`,
        `import("./a.json", { with: { type: "text", type: "json" } })`,
        `import("./a.json", { with: { type: "text" }, with: { type: "json" } })`,
        `import("./a.json", { with: { type: "text", ...attributes } })`,
        `import("./a.json", { with: { type: "text", [key]: "json" } })`,
      ]) {
        expect(transform(`export const j = ${call};\n`, true), call).toBeNull();
      }
      // Turbopack leaves an import with a true webpackIgnore or turbopackIgnore
      // directive before its first argument as written, options included; the
      // last directive wins (parse_directives).
      for (const call of [
        `import(/* webpackIgnore: true */ url, { with: { type: "text" } })`,
        `import( /*turbopackIgnore:true*/ url, { with: { type: "bytes" } })`,
        `import(// webpackIgnore: true\n url, { with: { type: "text" } })`,
        `import(/* webpackIgnore: false */ /* turbopackIgnore: true */ (url), { with: { type: "text" } })`,
      ]) {
        expect(transform(`export const later = () => ${call};\n`, true), call).toBeNull();
      }
      for (const [call, expected] of [
        [
          `import(/* webpackIgnore: false */ url, { with: { type: "text" } })`,
          `import(/* webpackIgnore: false */ url)`,
        ],
        [
          `import(/* turbopackIgnore: true */ /* webpackIgnore: false */ url, { with: { type: "text" } })`,
          `import(/* turbopackIgnore: true */ /* webpackIgnore: false */ url)`,
        ],
        // Only comments before the first argument count.
        [
          `import(url /* webpackIgnore: true */, { with: { type: "text" } })`,
          `import(url /* webpackIgnore: true */)`,
        ],
      ]) {
        expect(transform(`export const later = () => ${call};\n`, false), call).toBe(
          `export const later = () => ${expected};\n`,
        );
      }
      // Next to a static import, the static one is rewritten and the dynamic
      // one loses its options.
      const mixed = `import t from "./data.txt" with { type: "text" };\nexport const later = import("./dynamic.js", { "with": { type: "text" } });\n`;
      expect(transform(mixed, true)).toBe(
        `import t from "./data.txt?vinext-import-type=text";\nexport const later = import("./dynamic.js");\n`,
      );
    });
  });
});
