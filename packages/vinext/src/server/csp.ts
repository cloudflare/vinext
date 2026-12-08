import type { IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http";

const CSP_NONCE_SOURCE_REGEX = /^'nonce-([A-Za-z0-9+/_-]+={0,2})'$/;
type NodeHeaders = IncomingHttpHeaders | OutgoingHttpHeaders;

export function getScriptNonceFromHeader(cspHeaderValue: string): string | undefined {
  const directives = cspHeaderValue.split(";").map((directive) => directive.trim());

  // First try to find the directive for 'script-src', otherwise fall back to
  // 'default-src'. Matches Next.js (get-script-nonce-from-header.tsx), which
  // uses startsWith so the script-src-elem/script-src-attr variants are also
  // matched.
  const directive =
    directives.find((value) => value.startsWith("script-src")) ??
    directives.find((value) => value.startsWith("default-src"));

  if (!directive) {
    return undefined;
  }

  // The first well-formed nonce wins. A malformed one (anything outside the
  // base64/base64url alphabet, such as `"><script>`) is skipped, so the
  // request renders without it instead of failing, as Next.js does
  // (server/app-render/get-script-nonce-from-header.tsx, CSP_NONCE_SOURCE_REGEX).
  for (const source of directive.split(/\s+/).slice(1)) {
    const match = CSP_NONCE_SOURCE_REGEX.exec(source.trim());
    if (match) return match[1];
  }
  return undefined;
}

export function getScriptNonceFromHeaders(headers: Headers | null | undefined): string | undefined {
  const csp =
    headers?.get("content-security-policy") ?? headers?.get("content-security-policy-report-only");

  if (!csp) {
    return undefined;
  }

  return getScriptNonceFromHeader(csp);
}

// Only a single string value is read: an array (a header sent more than once)
// or a number yields no nonce, as in Next.js's getScriptNonceFromHeaders
// (server/app-render/get-script-nonce-from-header.tsx:9-17, `typeof csp ===
// 'string'`). An empty Content-Security-Policy falls back to the report-only
// header there too (`||`).
function getScriptNonceFromNodeHeaders(
  headers: NodeHeaders | null | undefined,
): string | undefined {
  const csp =
    headers?.["content-security-policy"] || headers?.["content-security-policy-report-only"];

  return typeof csp === "string" ? getScriptNonceFromHeader(csp) : undefined;
}

export function getScriptNonceFromNodeHeaderSources(
  ...headersList: readonly (NodeHeaders | null | undefined)[]
): string | undefined {
  for (const headers of headersList) {
    const nonce = getScriptNonceFromNodeHeaders(headers);
    if (nonce) {
      return nonce;
    }
  }

  return undefined;
}

export function getScriptNonceFromHeaderSources(
  ...headersList: readonly (Headers | null | undefined)[]
): string | undefined {
  for (const headers of headersList) {
    const nonce = getScriptNonceFromHeaders(headers);
    if (nonce) {
      return nonce;
    }
  }

  return undefined;
}
