import { describe, expect, it } from "vite-plus/test";
import {
  getScriptNonceFromHeader,
  getScriptNonceFromHeaderSources,
  getScriptNonceFromNodeHeaderSources,
  getScriptNonceFromHeaders,
} from "../packages/vinext/src/server/csp.js";

describe("CSP nonce helpers", () => {
  it("extracts the nonce from script-src", () => {
    expect(
      getScriptNonceFromHeader("default-src 'self'; script-src 'self' 'nonce-test-nonce';"),
    ).toBe("test-nonce");
  });

  it("falls back to default-src when script-src is absent", () => {
    expect(getScriptNonceFromHeader("default-src 'nonce-test-nonce'")).toBe("test-nonce");
  });

  it("prefers script-src over default-src when both are present", () => {
    expect(
      getScriptNonceFromHeader(
        "default-src 'nonce-default'; script-src 'self' 'nonce-script'; style-src 'self'",
      ),
    ).toBe("script");
  });

  it("extracts the nonce from script-src-elem when no plain script-src is present", () => {
    expect(getScriptNonceFromHeader("script-src-elem 'nonce-abc'; default-src 'self'")).toBe("abc");
  });

  it("extracts the nonce from script-src-attr when no plain script-src is present", () => {
    expect(getScriptNonceFromHeader("script-src-attr 'nonce-attr'; default-src 'self'")).toBe(
      "attr",
    );
  });

  it("matches the first script-src* directive (Next.js startsWith parity)", () => {
    expect(
      getScriptNonceFromHeader(
        "script-src-elem 'nonce-element'; script-src-attr 'nonce-attr'; script-src 'nonce-script'",
      ),
    ).toBe("element");
  });

  it("matches the first default-src* directive when falling back (Next.js startsWith parity)", () => {
    expect(
      getScriptNonceFromHeader(
        "default-src-elem 'nonce-element'; default-src-attr 'nonce-attr'; default-src 'nonce-default'",
      ),
    ).toBe("element");
  });

  it("only reads the first script-src* directive and does not scan later script-src directives", () => {
    // Next.js selects a single directive via find(startsWith('script-src')) and
    // extracts the nonce only from that directive, so a nonce on a later plain
    // script-src is not used.
    expect(
      getScriptNonceFromHeader("script-src-elem 'self'; script-src 'nonce-x'"),
    ).toBeUndefined();
  });

  it("parses the first matching nonce across extra whitespace and additional nonces", () => {
    expect(
      getScriptNonceFromHeader(
        "   script-src   'self'   'nonce-first'   'nonce-second'   'strict-dynamic' ",
      ),
    ).toBe("first");
  });

  it("returns undefined when script-src/default-src does not contain a valid nonce", () => {
    expect(getScriptNonceFromHeader("script-src 'nonce-'")).toBeUndefined();
    expect(getScriptNonceFromHeader("style-src 'nonce-test-nonce'")).toBeUndefined();
    expect(getScriptNonceFromHeader("")).toBeUndefined();
  });

  it("reads Content-Security-Policy-Report-Only when CSP is absent", () => {
    const headers = new Headers({
      "content-security-policy-report-only": "script-src 'nonce-test-nonce' 'strict-dynamic';",
    });

    expect(getScriptNonceFromHeaders(headers)).toBe("test-nonce");
  });

  it("prefers request CSP over fallback header sources", () => {
    const requestHeaders = new Headers({
      "content-security-policy": "script-src 'nonce-request-nonce' 'strict-dynamic';",
    });
    const middlewareHeaders = new Headers({
      "content-security-policy": "script-src 'nonce-response-nonce' 'strict-dynamic';",
    });

    expect(getScriptNonceFromHeaderSources(requestHeaders, middlewareHeaders)).toBe(
      "request-nonce",
    );
  });

  it("falls back to later header sources when request headers do not contain a nonce", () => {
    const requestHeaders = new Headers({
      "content-security-policy": "script-src 'self' 'strict-dynamic';",
    });
    const fallbackHeaders = new Headers({
      "content-security-policy-report-only": "script-src 'nonce-request-nonce' 'strict-dynamic';",
    });

    expect(getScriptNonceFromHeaderSources(requestHeaders, fallbackHeaders)).toBe("request-nonce");
  });

  it("reads the first nonce across Node request/response header sources without allocating Headers", () => {
    const requestHeaders = {
      "content-security-policy": "script-src 'self' 'strict-dynamic';",
    };
    const responseHeaders = {
      "content-security-policy-report-only": "script-src 'nonce-response-nonce' 'strict-dynamic';",
    };

    expect(getScriptNonceFromNodeHeaderSources(requestHeaders, responseHeaders)).toBe(
      "response-nonce",
    );
  });

  // Ported from Next.js: packages/next/src/server/app-render/get-script-nonce-from-header.test.ts
  // ("ignores non-string header values")
  it("ignores array Node header values", () => {
    expect(
      getScriptNonceFromNodeHeaderSources({
        "content-security-policy": [`script-src 'nonce-cmFuZG9tCg=='`],
      }),
    ).toBeUndefined();
    // An array CSP still wins over report-only, as Next's `||` keeps it.
    expect(
      getScriptNonceFromNodeHeaderSources({
        "content-security-policy": [`script-src 'nonce-cmFuZG9tCg=='`],
        "content-security-policy-report-only": `script-src 'nonce-cmVwb3J0'`,
      }),
    ).toBeUndefined();
    // A later source with a string value still provides the nonce.
    expect(
      getScriptNonceFromNodeHeaderSources(
        { "content-security-policy": [`script-src 'nonce-first'`] },
        { "content-security-policy": `script-src 'nonce-second'` },
      ),
    ).toBe("second");
  });

  it("falls back to report-only when the Node CSP header is empty", () => {
    expect(
      getScriptNonceFromNodeHeaderSources({
        "content-security-policy": "",
        "content-security-policy-report-only": `script-src 'nonce-cmVwb3J0'`,
      }),
    ).toBe("cmVwb3J0");
  });

  // Ported from Next.js: packages/next/src/server/app-render/get-script-nonce-from-header.test.ts
  it("ignores malformed nonce values", () => {
    expect(getScriptNonceFromHeader("script-src 'nonce-bad&nonce'")).toBeUndefined();
    expect(getScriptNonceFromHeader(`script-src 'nonce-"><script></script>"'`)).toBeUndefined();
    expect(getScriptNonceFromHeader(`script-src 'nonce-" onerror="alert(1)'`)).toBeUndefined();
  });

  it("skips malformed nonce values and keeps looking for a valid one", () => {
    expect(
      getScriptNonceFromHeader(`script-src 'nonce-" onerror="alert(1)' 'nonce-cmFuZG9tCg=='`),
    ).toBe("cmFuZG9tCg==");
  });
});
