import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import { DYNAMIC_REQUEST_ERROR } from "../packages/vinext/src/utils/dynamic-request-error.js";
import {
  isBenignAssetImportError,
  isCancelledRequestBodyEnqueueError,
  isSocketErrorBackstopInstalled,
  peerDisconnectCode,
} from "../packages/vinext/src/server/socket-error-backstop.js";

describe("peerDisconnectCode", () => {
  it("returns the matched code for peer-disconnect errors", () => {
    expect(peerDisconnectCode(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(
      "ECONNRESET",
    );
    expect(peerDisconnectCode(Object.assign(new Error("pipe"), { code: "EPIPE" }))).toBe("EPIPE");
    expect(peerDisconnectCode(Object.assign(new Error("aborted"), { code: "ECONNABORTED" }))).toBe(
      "ECONNABORTED",
    );
  });

  it("returns undefined for non-peer-disconnect errors", () => {
    expect(peerDisconnectCode(new Error("boom"))).toBeUndefined();
    expect(
      peerDisconnectCode(Object.assign(new Error("nope"), { code: "ENOENT" })),
    ).toBeUndefined();
    expect(
      peerDisconnectCode(Object.assign(new Error("ehost"), { code: "EHOSTUNREACH" })),
    ).toBeUndefined();
  });

  it("handles non-Error / null / primitive reasons without throwing", () => {
    // unhandledRejection can fire with arbitrary reason values.
    expect(peerDisconnectCode(null)).toBeUndefined();
    expect(peerDisconnectCode(undefined)).toBeUndefined();
    expect(peerDisconnectCode("ECONNRESET")).toBeUndefined();
    expect(peerDisconnectCode(42)).toBeUndefined();
    // Plain object with the right shape is accepted (Node sometimes
    // emits these from native stream errors).
    expect(peerDisconnectCode({ code: "ECONNRESET" })).toBe("ECONNRESET");
    expect(peerDisconnectCode({ code: "OTHER" })).toBeUndefined();
  });
});

describe("isBenignAssetImportError", () => {
  // Regression coverage for the react-version deploy suite (issue #1510):
  // a floating `import(new URL("./style.css", import.meta.url).href)` in an
  // edge API route rejects at module-load time and must not crash the build
  // or the running server.

  it("matches ERR_UNKNOWN_FILE_EXTENSION for static assets present on disk", () => {
    // Shape Node throws when the asset resolves but is not an ES module.
    const err = Object.assign(
      new Error('Unknown file extension ".css" for /app/dist/server/ssr/style.css'),
      { code: "ERR_UNKNOWN_FILE_EXTENSION" },
    );
    expect(isBenignAssetImportError(err)).toBe(true);

    for (const ext of [".scss", ".png", ".svg", ".woff2", ".wasm", ".txt"]) {
      const e = Object.assign(new Error(`Unknown file extension "${ext}" for /x/y${ext}`), {
        code: "ERR_UNKNOWN_FILE_EXTENSION",
      });
      expect(isBenignAssetImportError(e), ext).toBe(true);
    }
  });

  it("matches ERR_MODULE_NOT_FOUND only when the missing URL is a static asset", () => {
    // Shape Node throws when the asset URL does not resolve (chunk lives in
    // dist/server/, the source asset is not co-located).
    const cssMissing = Object.assign(new Error("Cannot find module ..."), {
      code: "ERR_MODULE_NOT_FOUND",
      url: "file:///app/dist/server/ssr/style.css",
    });
    expect(isBenignAssetImportError(cssMissing)).toBe(true);

    const cssWithQuery = Object.assign(new Error("Cannot find module ..."), {
      code: "ERR_MODULE_NOT_FOUND",
      url: "file:///app/dist/server/ssr/style.css?v=123",
    });
    expect(isBenignAssetImportError(cssWithQuery)).toBe(true);
  });

  it("does NOT absorb missing JS/TS modules (real bugs must still crash)", () => {
    for (const url of [
      "file:///app/dist/server/missing.js",
      "file:///app/dist/server/missing.mjs",
      "file:///app/dist/server/missing.ts",
      "file:///app/dist/server/missing", // no extension (bare specifier)
    ]) {
      const err = Object.assign(new Error("Cannot find module ..."), {
        code: "ERR_MODULE_NOT_FOUND",
        url,
      });
      expect(isBenignAssetImportError(err), url).toBe(false);
    }

    // A bare package that can't be resolved has no usable `url` field.
    const bare = Object.assign(new Error("Cannot find package 'twoslash'"), {
      code: "ERR_MODULE_NOT_FOUND",
    });
    expect(isBenignAssetImportError(bare)).toBe(false);
  });

  it("does NOT absorb unrelated error codes or non-object reasons", () => {
    expect(isBenignAssetImportError(new Error("boom"))).toBe(false);
    expect(
      isBenignAssetImportError(Object.assign(new Error("nope"), { code: "ERR_REQUIRE_ESM" })),
    ).toBe(false);
    expect(isBenignAssetImportError(null)).toBe(false);
    expect(isBenignAssetImportError(undefined)).toBe(false);
    expect(isBenignAssetImportError("ERR_UNKNOWN_FILE_EXTENSION")).toBe(false);
    expect(isBenignAssetImportError(42)).toBe(false);
  });
});

describe("isCancelledRequestBodyEnqueueError", () => {
  function invalidStateError(message: string, frame: string) {
    const err = Object.assign(new TypeError(`Invalid state: ${message}`), {
      code: "ERR_INVALID_STATE",
    });
    err.stack = [
      `TypeError [ERR_INVALID_STATE]: Invalid state: ${message}`,
      "    at ReadableStreamDefaultController.enqueue (node:internal/webstreams/readablestream:1102:13)",
      frame,
      "    at IncomingMessage.emit (node:events:509:28)",
      "    at Readable.read (node:internal/streams/readable:784:10)",
      "    at flow (node:internal/streams/readable:1290:53)",
    ].join("\n");
    return err;
  }

  it("matches the Readable.toWeb() adapter enqueueing after cancel", () => {
    expect(
      isCancelledRequestBodyEnqueueError(
        invalidStateError(
          "Controller is already closed",
          "    at IncomingMessage.onData (node:internal/webstreams/adapters:513:16)",
        ),
      ),
    ).toBe(true);
  });

  it("does NOT absorb closed-controller errors from other call sites", () => {
    expect(
      isCancelledRequestBodyEnqueueError(
        invalidStateError(
          "Controller is already closed",
          "    at Object.onData (file:///app/server/stream.js:12:3)",
        ),
      ),
    ).toBe(false);
    expect(
      isCancelledRequestBodyEnqueueError(
        invalidStateError(
          "ReadableStream is locked",
          "    at IncomingMessage.onData (node:internal/webstreams/adapters:513:16)",
        ),
      ),
    ).toBe(false);
    expect(isCancelledRequestBodyEnqueueError(new Error("Controller is already closed"))).toBe(
      false,
    );
    expect(isCancelledRequestBodyEnqueueError(null)).toBe(false);
    expect(isCancelledRequestBodyEnqueueError("ERR_INVALID_STATE")).toBe(false);
  });
});

describe("installSocketErrorBackstop", () => {
  it("skips installation in test runners", () => {
    // process.env.VITEST is "true" inside Vitest workers, so import-time
    // installation is short-circuited and the predicate stays false.
    expect(process.env.VITEST).toBe("true");
    expect(isSocketErrorBackstopInstalled()).toBe(false);
  });
});

describe("installSocketErrorBackstop listeners", () => {
  // Vitest workers skip installation, so exercise the real listeners in a
  // child process with the test-runner env vars cleared.
  const backstopUrl = pathToFileURL(
    path.resolve(import.meta.dirname, "../packages/vinext/src/server/socket-error-backstop.ts"),
  ).href;

  // Node strips the types but doesn't map the source's `.js` specifiers to
  // their `.ts` files, so a resolve hook does.
  function spawnWithBackstop(
    body: string,
    env: Record<string, string> = {},
    nodeArgs: string[] = [],
  ) {
    const script = `
      import { existsSync } from "node:fs";
      import { registerHooks } from "node:module";
      import { fileURLToPath } from "node:url";
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier.endsWith(".js") && context.parentURL?.endsWith(".ts")) {
            const ts = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
            if (existsSync(fileURLToPath(ts))) return nextResolve(ts.href, context);
          }
          return nextResolve(specifier, context);
        },
      });
      const { installSocketErrorBackstop } = await import(${JSON.stringify(backstopUrl)});
      ${body}
    `;
    return spawnSync(process.execPath, [...nodeArgs, "--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { ...process.env, VITEST: "", NODE_ENV: "production", ...env },
      timeout: 10_000,
    });
  }

  function runWithBackstop(install: string, env: Record<string, string> = {}) {
    return spawnWithBackstop(
      `
      ${install}
      process.on("unhandledRejection", () => console.log("app handler saw rejection"));
      void Promise.reject(new Error("floating rejection"));
      setTimeout(() => { throw new Error("uncaught throw"); }, 10);
      setTimeout(() => console.log("still running"), 50);
    `,
      env,
    );
  }

  // Next.js's router server logs uncaught exceptions and unhandled rejections
  // and keeps serving (packages/next/src/server/lib/router-server.ts, `logError`).
  it("logs and keeps running on a production server, even when installed first without the opt-in", () => {
    // Mirrors index.ts installing at module load before startProdServer opts in.
    const result = runWithBackstop(
      "installSocketErrorBackstop(); installSocketErrorBackstop({ runningServer: true });",
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("app handler saw rejection");
    expect(result.stdout).toContain("still running");
    expect(result.stderr).toContain("[vinext] unhandledRejection: Error: floating rejection");
    expect(result.stderr).toContain("[vinext] uncaughtException: Error: uncaught throw");
  });

  // Jest sets NODE_ENV=test, and the Next.js deploy suite's `vinext start`
  // inherits it; `next start` installs its handlers whatever NODE_ENV is.
  it("logs and keeps running on a production server started with NODE_ENV=test", () => {
    const result = runWithBackstop(
      "installSocketErrorBackstop(); installSocketErrorBackstop({ runningServer: true });",
      { NODE_ENV: "test" },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("still running");
    expect(result.stderr).toContain("[vinext] unhandledRejection: Error: floating rejection");
  });

  it("re-throws outside a running production server", () => {
    const result = runWithBackstop("installSocketErrorBackstop();");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Error: floating rejection");
    expect(result.stdout).not.toContain("app handler saw rejection");
    expect(result.stdout).not.toContain("still running");
  });

  const RENDER_WORKER_INSTALL = "installSocketErrorBackstop({ prerenderWorker: true });";

  // Next.js's static export worker only logs unhandled rejections
  // (packages/next/src/export/worker.ts). vinext deliberately fails the build
  // instead, so a failure can't silently produce a page built without it.
  it("reports an unhandled rejection and exits in a prerender worker", () => {
    const result = spawnWithBackstop(
      `
      ${RENDER_WORKER_INSTALL}
      void Promise.reject(new Error("floating rejection"));
      setTimeout(() => console.log("still running"), 50);
    `,
      { VINEXT_PRERENDER: "1" },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("still running");
    expect(result.stderr).toContain(
      "[vinext] unhandledRejection during prerender: Error: floating rejection",
    );
  });

  // Ported from Next.js: test/e2e/react-version/pages/api/pages-api-edge-url-dep.js
  // https://github.com/vercel/next.js/blob/canary/test/e2e/react-version/pages/api/pages-api-edge-url-dep.js
  // A floating `import(new URL(...).href)` is too dynamic, so
  // vinext:ignore-dynamic-requests compiles it to this rejection, as Turbopack
  // does, and Next.js still builds the app.
  it("logs a compiled too-dynamic import() rejection and keeps rendering in a prerender worker", () => {
    const result = spawnWithBackstop(
      `
      ${RENDER_WORKER_INSTALL}
      void Promise.resolve().then(() => {
        const error = new Error(${JSON.stringify(DYNAMIC_REQUEST_ERROR)});
        error.code = "MODULE_NOT_FOUND";
        throw error;
      });
      setTimeout(() => console.log("still running"), 50);
    `,
      { VINEXT_PRERENDER: "1" },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("still running");
    expect(result.stderr).toContain(`[vinext] unhandledRejection: Error: ${DYNAMIC_REQUEST_ERROR}`);
  });

  // In strict mode Node raises an unhandled rejection as an uncaught
  // exception first, then emits unhandledRejection once that's handled; it's
  // classified once, as a rejection.
  it("classifies rejections the same with --unhandled-rejections=strict", () => {
    const compiled = spawnWithBackstop(
      `
      ${RENDER_WORKER_INSTALL}
      void Promise.resolve().then(() => {
        const error = new Error(${JSON.stringify(DYNAMIC_REQUEST_ERROR)});
        error.code = "MODULE_NOT_FOUND";
        throw error;
      });
      setTimeout(() => console.log("still running"), 50);
    `,
      { VINEXT_PRERENDER: "1" },
      ["--unhandled-rejections=strict"],
    );
    expect(compiled.status).toBe(0);
    expect(compiled.stdout).toContain("still running");
    // Logged once, though Node reports it as both events in strict mode.
    expect(compiled.stderr.split("[vinext] unhandledRejection:").length - 1).toBe(1);
    expect(compiled.stderr).toContain(
      `[vinext] unhandledRejection: Error: ${DYNAMIC_REQUEST_ERROR}`,
    );

    const other = spawnWithBackstop(
      `
      ${RENDER_WORKER_INSTALL}
      void Promise.reject(new Error("floating rejection"));
      setTimeout(() => console.log("still running"), 50);
    `,
      { VINEXT_PRERENDER: "1" },
      ["--unhandled-rejections=strict"],
    );
    expect(other.status).toBe(1);
    expect(other.stderr).toContain(
      "[vinext] unhandledRejection during prerender: Error: floating rejection",
    );
  });

  // Node raises a rejection from an ESM entry's top-level await with the
  // unhandledRejection origin but emits no unhandledRejection event for it.
  // The entry failed to evaluate, so it's an uncaught exception, whatever it
  // rejected with.
  it("reports a rejected top-level await in an ESM entry as an uncaught exception", () => {
    const plain = spawnWithBackstop(
      `
      ${RENDER_WORKER_INSTALL}
      await Promise.reject(new Error("top-level await rejection"));
    `,
      { VINEXT_PRERENDER: "1" },
    );
    expect(plain.status).toBe(1);
    expect(plain.stderr).toContain(
      "[vinext] uncaughtException during prerender: Error: top-level await rejection",
    );

    const compiled = spawnWithBackstop(
      `
      ${RENDER_WORKER_INSTALL}
      await Promise.reject(Object.assign(new Error(${JSON.stringify(DYNAMIC_REQUEST_ERROR)}), { code: "MODULE_NOT_FOUND" }));
    `,
      { VINEXT_PRERENDER: "1" },
    );
    expect(compiled.status).toBe(1);
    expect(compiled.stderr).toContain("[vinext] uncaughtException during prerender:");

    const signal = spawnWithBackstop(
      `
      ${RENDER_WORKER_INSTALL}
      await Promise.reject(Object.assign(new Error("NEXT_UNAUTHORIZED"), { digest: "NEXT_HTTP_ERROR_FALLBACK;401" }));
    `,
      { VINEXT_PRERENDER: "1" },
    );
    expect(signal.status).toBe(78);
    expect(signal.stderr).toContain(
      "A Next.js API that uses exceptions to signal framework behavior was uncaught",
    );
  });

  // stderr is a pipe here, as in CI, where a write can still be pending when
  // the worker exits.
  it("writes the whole report before a prerender worker exits", () => {
    const result = spawnWithBackstop(
      `
      ${RENDER_WORKER_INSTALL}
      void Promise.reject(new Error("x".repeat(262144) + "END_OF_REPORT"));
    `,
      { VINEXT_PRERENDER: "1" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("END_OF_REPORT");
  });

  it("reports any other MODULE_NOT_FOUND rejection and exits in a prerender worker", () => {
    const result = spawnWithBackstop(
      `
      ${RENDER_WORKER_INSTALL}
      void Promise.reject(Object.assign(new Error("Cannot find module './missing.js'"), { code: "MODULE_NOT_FOUND" }));
      setTimeout(() => console.log("still running"), 50);
    `,
      { VINEXT_PRERENDER: "1" },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("still running");
    expect(result.stderr).toContain("[vinext] unhandledRejection during prerender:");
  });

  // Without a per-page generation timeout, a request the throw left waiting
  // would hang the build, so the worker ends with the reported error.
  it("reports an uncaught exception and exits in a prerender worker", () => {
    const result = spawnWithBackstop(
      `
      ${RENDER_WORKER_INSTALL}
      setTimeout(() => { throw new Error("uncaught throw"); }, 10);
      setTimeout(() => console.log("still running"), 50);
    `,
      { VINEXT_PRERENDER: "1" },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("still running");
    expect(result.stderr).toContain(
      "[vinext] uncaughtException during prerender: Error: uncaught throw",
    );
  });

  // A Workers server bundle can replace `globalThis.process` with a polyfill
  // after the worker installs the backstop (see prerender-server-entry.ts).
  it("keeps the real process when a server bundle replaces the global one", () => {
    const result = spawnWithBackstop(
      `
      ${RENDER_WORKER_INSTALL}
      Object.defineProperty(globalThis, "process", {
        configurable: true,
        value: { env: {}, exit() { throw new Error("polyfill exit"); } },
        writable: true,
      });
      setTimeout(() => { throw new Error("uncaught throw"); }, 10);
    `,
      { VINEXT_PRERENDER: "1" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "[vinext] uncaughtException during prerender: Error: uncaught throw",
    );
    expect(result.stderr).not.toContain("polyfill exit");
  });

  // The build process sets VINEXT_PRERENDER too while it drives the workers;
  // like Next.js's build process it fails on these errors.
  it("re-throws during prerender outside a render worker", () => {
    const result = runWithBackstop("installSocketErrorBackstop();", { VINEXT_PRERENDER: "1" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Error: floating rejection");
    expect(result.stdout).not.toContain("app handler saw rejection");
    expect(result.stdout).not.toContain("still running");
  });

  // A build keeps NODE_ENV=test for its prerender workers.
  it("reports an unhandled rejection in a prerender worker with NODE_ENV=test", () => {
    const result = spawnWithBackstop(
      `
      ${RENDER_WORKER_INSTALL}
      void Promise.reject(new Error("floating rejection"));
      setTimeout(() => console.log("still running"), 50);
    `,
      { NODE_ENV: "test", VINEXT_PRERENDER: "1" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "[vinext] unhandledRejection during prerender: Error: floating rejection",
    );
  });

  // Next.js's router server registers a no-op `rejectionHandled` listener, so
  // a late-awaited rejection prints no PromiseRejectionHandledWarning.
  it("doesn't warn when a rejection is handled late on a production server", () => {
    const result = spawnWithBackstop(
      `
      installSocketErrorBackstop({ runningServer: true });
      const preloaded = Promise.reject(new Error("preloaded rejection"));
      setTimeout(() => preloaded.catch(() => console.log("handled late")), 10);
      setTimeout(() => console.log("still running"), 50);
    `,
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("handled late");
    expect(result.stderr).not.toContain("PromiseRejectionHandledWarning");
  });

  // NEXT_HTTP_ERROR_FALLBACK;401 is the digest unauthorized() throws
  // (shims/navigation-errors.ts).
  function runSignalWithBackstop(trigger: string, digest = "NEXT_HTTP_ERROR_FALLBACK;401") {
    return spawnWithBackstop(
      `
      const unauthorized = () => {
        throw Object.assign(new Error("NEXT_UNAUTHORIZED"), { digest: ${JSON.stringify(digest)} });
      };
      ${RENDER_WORKER_INSTALL}
      ${trigger}
      setTimeout(() => console.log("still running"), 50);
    `,
      { VINEXT_PRERENDER: "1" },
    );
  }

  // Like Next.js's isNextRouterError, only a valid signal digest is ignored.
  it("reports an unhandled rejection whose digest only looks like a signal", () => {
    const result = runSignalWithBackstop(
      "void Promise.resolve().then(() => unauthorized());",
      "NEXT_HTTP_ERROR_FALLBACK;500",
    );
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("still running");
    expect(result.stderr).toContain(
      "[vinext] unhandledRejection during prerender: Error: NEXT_UNAUTHORIZED",
    );
  });

  it("ignores an unhandled navigation signal during prerender", () => {
    const result = runSignalWithBackstop("void Promise.resolve().then(() => unauthorized());");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("still running");
    expect(result.stderr).toBe("");
  });

  it("fails the prerender with a reported error for an uncaught navigation signal", () => {
    const result = runSignalWithBackstop("setTimeout(() => unauthorized(), 10);");
    expect(result.status).toBe(78);
    expect(result.stdout).not.toContain("still running");
    expect(result.stderr).toContain(
      "A Next.js API that uses exceptions to signal framework behavior was uncaught",
    );
    expect(result.stderr).toContain("NEXT_UNAUTHORIZED");
  });
});
