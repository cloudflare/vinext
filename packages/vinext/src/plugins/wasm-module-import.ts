import fs from "node:fs";
import path from "pathslash";
import type { Plugin } from "vite";
import { stripViteModuleQuery } from "../utils/path.js";

const WASM_INSTANCE_PREFIX = "\0vinext-wasm-instance:";
// A worker's `.wasm` import that the Cloudflare plugin made a `CompiledWasm`
// module (@cloudflare/vite-plugin `additionalModulesPlugin`): its default
// export stays that compiled module, and its exports are added.
const WASM_WORKERS_PREFIX = "\0vinext-wasm-workers:";
const CLOUDFLARE_COMPILED_WASM_RE =
  /^__CLOUDFLARE_MODULE__CompiledWasm__(.+)__CLOUDFLARE_MODULE__$/;
// A WebAssembly import's module, as the instance module imports it: the
// request and the `.wasm` file it resolves from, since the instance module's
// own id is virtual and has no directory.
const WASM_IMPORT_PREFIX = "vinext-wasm-import:";
const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/;
// oxlint-disable-next-line no-control-regex -- null byte prefix is intentional (Vite virtual module convention)
const WASM_MODULE_ID_RE = /^\u0000vinext-wasm-(?:module|instance|workers):(.+)$/;

/** The `.wasm` file behind one of this plugin's module ids, or null. */
export function wasmFileOfModuleId(id: string): string | null {
  return WASM_MODULE_ID_RE.exec(id)?.[1] ?? null;
}

/**
 * vinext:wasm-module-import — WebAssembly imports, as Next.js 16.4.6 with
 * Turbopack builds them (turbopack/crates/turbopack/src/module_options/mod.rs
 * `ModuleType::WebAssembly` for `*.wasm`):
 *
 * - `import x from '*.wasm?module'`: the compiled WebAssembly.Module, on the
 *   server (turbopack-wasm/src/loader.rs `compiling_loader_source`).
 *   Resolutions marked external by Vite or a target adapter are preserved.
 *   For non-external resolutions, this plugin reads the WASM file, inlines it
 *   as base64, and exports a compiled WebAssembly.Module. Fixes #1351.
 * - `import { add } from '*.wasm'` (the ES module integration): the module is
 *   instantiated with its imports, imported from the modules it names, and
 *   its exports are the module's exports, on the server and in the browser
 *   (loader.rs `instantiating_loader_source`).
 * - On a Cloudflare worker, both: `import mod from '*.wasm'` is still the
 *   compiled module (the Workers convention), and the named exports come
 *   from instantiating it, as Turbopack's edge runtime instantiates its
 *   compiled module (turbopack-wasm/js/src/edge/loadWasm.ts:34).
 */
export function createWasmModuleImportPlugin(): Plugin {
  return {
    name: "vinext:wasm-module-import",
    enforce: "pre",

    resolveId: {
      // Match import specifiers that end with `.wasm?module`. The exact
      // match (no extra query params) is intentional: `?module` as the
      // entire query string is the documented Cloudflare/Next.js
      // convention, and anything else (e.g. `?module&v=1`) is not a shape
      // we want to silently claim — leave it to the bundler to error on.
      // Plain `.wasm` specifiers and an instance module's imports too.
      filter: { id: [/\.wasm(?:\?module)?$/, new RegExp(`^${WASM_IMPORT_PREFIX}`)] },
      async handler(source: string, importer: string | undefined, resolveOptions) {
        if (source.startsWith(WASM_IMPORT_PREFIX)) {
          const [wasmFile, request] = JSON.parse(source.slice(WASM_IMPORT_PREFIX.length)) as [
            string,
            string,
          ];
          return this.resolve(request, wasmFile, resolveOptions);
        }

        // Skip imports originating from @vercel/og — vinext:og-font-patch
        // converts those to dynamic imports whose .catch() fallback reads from
        // disk on Node.js.  If we intercept them here and inline the bytes as
        // base64, the dynamic import succeeds on Node.js too, defeating the
        // fallback, causing the ~1.3 MB resvg WASM to be shipped twice, and
        // breaking findEmittedWasmAsset dedup in vinext:og-assets.
        //
        // The substring predicate deliberately mirrors the
        // vinext:og-font-patch transform filter (`id.includes("@vercel/og")`
        // in index.ts) — the two must never diverge, or an id matched by the
        // font-patch transform could slip past this guard and reintroduce
        // the double-shipped-WASM bug.
        const importerPath = importer
          ? stripViteModuleQuery(importer.startsWith("\0") ? importer.slice(1) : importer)
          : "";
        if (importerPath.includes("@vercel/og")) return null;

        if (!source.endsWith("?module")) {
          // The ES module integration. Another plugin's resolution is kept
          // (a virtual module, an adapter's external), except the Cloudflare
          // plugin's compiled module, which a module of both shapes wraps.
          const resolved = await this.resolve(source, importer, {
            ...resolveOptions,
            skipSelf: true,
          });
          if (resolved?.external) {
            const compiled = CLOUDFLARE_COMPILED_WASM_RE.exec(resolved.id);
            return compiled ? `${WASM_WORKERS_PREFIX}${compiled[1]}` : resolved;
          }
          if (!resolved || resolved.id.startsWith("\0")) return resolved;
          const wasmFile = stripViteModuleQuery(resolved.id);
          if (!wasmFile.endsWith(".wasm") || !path.isAbsolute(wasmFile)) return resolved;
          return `${WASM_INSTANCE_PREFIX}${wasmFile}`;
        }

        // `?module` is a server/edge convention with no meaning in browser
        // bundles, and the emitted top-level await may not be valid for the
        // configured client build.target. Never claim the import for the
        // client environment — leave it to the bundler, which errors loudly
        // instead of silently shipping TLA into a client chunk.
        if (this.environment?.name === "client") return null;

        // Let Vite's resolver find the absolute path (it handles
        // relative specifiers, tsconfig paths, etc.), then strip the
        // ?module query so the result is a real file path.
        const resolved = await this.resolve(source, importer, { skipSelf: true });
        if (!resolved) return null;
        if (resolved.external) return resolved;
        const filePath = stripViteModuleQuery(resolved.id);
        return `\0vinext-wasm-module:${filePath}`;
      },
    },

    load: {
      // oxlint-disable-next-line no-control-regex -- null byte prefix is intentional (Vite virtual module convention)
      filter: { id: /^\u0000vinext-wasm-(?:module|instance|workers):/ },
      handler(id: string) {
        const workers = id.startsWith(WASM_WORKERS_PREFIX);
        if (workers || id.startsWith(WASM_INSTANCE_PREFIX)) {
          // The instance module needs the compiled module's imports and
          // exports (asynchronous); the `?module` module below stays a
          // synchronous load.
          const loadInstanceModule = async () => {
            const wasmFile = id.slice(
              (workers ? WASM_WORKERS_PREFIX : WASM_INSTANCE_PREFIX).length,
            );
            this.addWatchFile(wasmFile);
            let wasmModule: WebAssembly.Module;
            try {
              wasmModule = await WebAssembly.compile(new Uint8Array(fs.readFileSync(wasmFile)));
            } catch (error) {
              return this.error(
                `[vinext] Could not read WASM file: ${wasmFile}: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
            if (workers) {
              // A worker app may instantiate the default export itself, with
              // imports it provides (wasm-bindgen's `wbg`, an `env`): only a
              // module whose imports all resolve gets instantiated, so those
              // keep building, and only their named imports are missing.
              let instantiable = true;
              for (const { module } of WebAssembly.Module.imports(wasmModule)) {
                const resolved = await this.resolve(module, wasmFile);
                if (!resolved || resolved.external) {
                  instantiable = false;
                  break;
                }
              }
              return {
                code: instanceModuleSource(wasmFile, wasmModule, "workers", instantiable),
                moduleType: "js" as const,
              };
            }
            return {
              code: instanceModuleSource(
                wasmFile,
                wasmModule,
                this.environment?.config.consumer === "client" ? "client" : "server",
                true,
              ),
              moduleType: "js" as const,
            };
          };
          return loadInstanceModule();
        }
        // oxlint-disable-next-line no-control-regex -- null byte prefix is intentional (Vite virtual module convention)
        const filePath = id.replace(/^\u0000vinext-wasm-module:/, "");
        // Record the dependency on the underlying .wasm file so editing it
        // in dev invalidates and reloads the importing module.
        this.addWatchFile(filePath);
        let bytes: Buffer;
        try {
          bytes = fs.readFileSync(filePath);
        } catch {
          // `this.error` throws; returning it makes the control flow
          // explicit so no non-null assertion is needed below.
          return this.error(`[vinext] Could not read WASM file: ${filePath}`);
        }
        // Inline the WASM binary as a base64 string and compile it at
        // module initialisation time.  atob() is available on Node 16+,
        // browsers, and workerd. Top-level await is safe because the
        // resolveId handler above never claims `.wasm?module` for the
        // client environment, so this output only lands in server/edge
        // (SSR) bundles, where Vite/Rolldown always emits ESM.
        const base64 = bytes.toString("base64");
        return [
          `const _b64 = ${JSON.stringify(base64)};`,
          `const _buf = Uint8Array.from(atob(_b64), c => c.charCodeAt(0));`,
          `export default await WebAssembly.compile(_buf.buffer);`,
        ].join("\n");
      },
    },
  };
}

/**
 * The instance module of a `.wasm` file, like Turbopack's
 * `instantiating_loader_source` (turbopack-wasm/src/loader.rs:16): it imports
 * each value the WebAssembly module imports from the module it names (so a
 * missing one fails the build, not the instantiation), instantiates the
 * module with them, and exports the instance's exports under their own names.
 *
 * On the server the compiled module comes from the `?module` import above
 * (base64 inlined, or the Cloudflare plugin's compiled module on a worker,
 * which is also the default export there); in the browser the file is
 * fetched from its URL, like
 * turbopack-wasm/js/src/browser/loadWasm.ts, with a buffered fallback for a
 * server that sends another content type.
 */
function instanceModuleSource(
  wasmFile: string,
  wasmModule: WebAssembly.Module,
  target: "client" | "server" | "workers",
  instantiate: boolean,
): string {
  const lines: string[] = [];
  if (target === "workers") {
    lines.push(
      `import __vinext_wasm_module from ${JSON.stringify(`${wasmFile}?module`)};`,
      `export default __vinext_wasm_module;`,
    );
    if (!instantiate) return lines.join("\n");
  }
  // Local bindings by import name, by module.
  const importsByModule = new Map<string, Map<string, string>>();
  let importCount = 0;
  for (const { module, name } of WebAssembly.Module.imports(wasmModule)) {
    let items = importsByModule.get(module);
    if (!items) importsByModule.set(module, (items = new Map()));
    if (!items.has(name)) items.set(name, `__vinext_wasm_import_${importCount++}`);
  }
  const importObject: string[] = [];
  for (const [module, items] of importsByModule) {
    const specifier = `${WASM_IMPORT_PREFIX}${JSON.stringify([wasmFile, module])}`;
    const specifiers = [...items].map(([name, local]) => `${moduleExportName(name)} as ${local}`);
    lines.push(`import { ${specifiers.join(", ")} } from ${JSON.stringify(specifier)};`);
    const values = [...items].map(([name, local]) => `${JSON.stringify(name)}: ${local}`);
    importObject.push(`${JSON.stringify(module)}: { ${values.join(", ")} }`);
  }
  const imports = `{ ${importObject.join(", ")} }`;

  if (target === "client") {
    lines.push(
      `import __vinext_wasm_url from ${JSON.stringify(`${wasmFile}?url`)};`,
      `const __vinext_wasm_response = await fetch(__vinext_wasm_url);`,
      `if (!__vinext_wasm_response.ok) {`,
      `  throw new Error("Failed to load WebAssembly module " + __vinext_wasm_url + ": " + __vinext_wasm_response.status);`,
      `}`,
      `const { instance: __vinext_wasm_instance } =`,
      `  typeof WebAssembly.instantiateStreaming === "function" &&`,
      `  (__vinext_wasm_response.headers.get("content-type") || "").startsWith("application/wasm")`,
      `    ? await WebAssembly.instantiateStreaming(__vinext_wasm_response, ${imports})`,
      `    : await WebAssembly.instantiate(await __vinext_wasm_response.arrayBuffer(), ${imports});`,
    );
  } else {
    if (target === "server") {
      lines.push(`import __vinext_wasm_module from ${JSON.stringify(`${wasmFile}?module`)};`);
    }
    lines.push(
      `const __vinext_wasm_instance = await WebAssembly.instantiate(__vinext_wasm_module, ${imports});`,
    );
  }

  const exported: string[] = [];
  WebAssembly.Module.exports(wasmModule).forEach(({ name }, index) => {
    // On a worker, `default` is the compiled module.
    if (target === "workers" && name === "default") return;
    const local = `__vinext_wasm_export_${index}`;
    lines.push(`const ${local} = __vinext_wasm_instance.exports[${JSON.stringify(name)}];`);
    exported.push(`${local} as ${moduleExportName(name)}`);
  });
  lines.push(`export { ${exported.join(", ")} };`);
  return lines.join("\n");
}

/** An import or export name: an identifier, else a string (ES2022). */
function moduleExportName(name: string): string {
  return IDENTIFIER_RE.test(name) ? name : JSON.stringify(name);
}
