import ipaddr from "ipaddr.js";
import { pathnameGlobToRegex } from "../server/image-local-patterns.js";

/**
 * Image remote pattern validation.
 *
 * Validates remote image URLs against the `images.remotePatterns` and
 * `images.domains` config from next.config.js. This prevents SSRF and
 * open-redirect attacks by blocking URLs that don't match any configured
 * pattern.
 *
 * Globs are read like Next.js's picomatch calls, `makeRe(hostname)` and
 * `makeRe(pathname ?? "**", { dot: true })`; protocol, port, and search are
 * matched exactly when specified.
 */

export type RemotePattern = {
  protocol?: string;
  hostname: string;
  port?: string;
  pathname?: string;
  search?: string;
};

/**
 * Match a hostname against a hostname glob, reading `*` and `**` like Next.js's
 * picomatch with its default options (`makeRe(hostname)`). Only `/` separates
 * segments there, and a hostname has none, so:
 *   - any `*` run, `**` included, matches zero or more characters, dots
 *     included (`*.example.com` matches `a.b.example.com`);
 *   - a pattern starting with `*` doesn't match a hostname starting with `.`.
 * Other picomatch syntax (braces, `?`, classes) is matched literally.
 *
 * picomatch compiles `.*` and `*.*` through its fast paths
 * (`parse.fastpaths`), where the final `*` must match at least one character:
 * `*.*` doesn't match `example.` and `.*` doesn't match `.`.
 *
 * With `*` as the only wildcard, no regex is needed: the literals between the
 * runs must appear in order, the first at the start and the last at the end,
 * and taking each middle one at its leftmost position is enough.
 */
function matchHostnameGlob(pattern: string, hostname: string): boolean {
  const literals = pattern.split(/\*+/);
  if (literals.length === 1) return hostname === pattern;
  const first = literals[0];
  const last = literals[literals.length - 1];
  if (first === "" && hostname.startsWith(".")) return false;
  if (hostname.length < first.length + last.length) return false;
  if (!hostname.startsWith(first) || !hostname.endsWith(last)) return false;
  let position = first.length;
  const end = hostname.length - last.length;
  for (let i = 1; i < literals.length - 1; i++) {
    const found = hostname.indexOf(literals[i], position);
    if (found === -1 || found + literals[i].length > end) return false;
    position = found + literals[i].length;
  }
  // The fast paths' final `*` needs a character between the last middle
  // literal (taken leftmost) and the end.
  if ((pattern === ".*" || pattern === "*.*") && position >= end) return false;
  return true;
}

/**
 * Check whether a URL matches a single remote pattern.
 * Follows the same semantics as Next.js's matchRemotePattern().
 */
export function matchRemotePattern(pattern: RemotePattern, url: URL): boolean {
  // Protocol check (strip trailing colon for comparison)
  if (pattern.protocol !== undefined) {
    if (pattern.protocol.replace(/:$/, "") !== url.protocol.replace(/:$/, "")) {
      return false;
    }
  }

  // Port check
  if (pattern.port !== undefined) {
    if (pattern.port !== url.port) {
      return false;
    }
  }

  // Hostname check (required field)
  if (pattern.hostname === undefined) {
    throw new Error(`Pattern should define hostname but found\n${JSON.stringify(pattern)}`);
  }
  if (!matchHostnameGlob(pattern.hostname, url.hostname)) {
    return false;
  }

  // Search/query string check
  if (pattern.search !== undefined) {
    if (pattern.search !== url.search) {
      return false;
    }
  }

  // Pathname check — defaults to ** (match everything) if not specified
  if (!pathnameGlobToRegex(pattern.pathname ?? "**").test(url.pathname)) {
    return false;
  }

  return true;
}

/**
 * Check whether a URL matches any configured remote pattern or legacy domain.
 */
export function hasRemoteMatch(
  domains: string[],
  remotePatterns: RemotePattern[],
  url: URL,
): boolean {
  return (
    domains.some((domain) => url.hostname === domain) ||
    remotePatterns.some((p) => matchRemotePattern(p, url))
  );
}

// ─── Private IP detection ───────────────────────────────────────────────

const IPV4_LITERAL_CHARS_RE = /^[0-9a-fA-FxX.]+$/;

/**
 * Determine whether a string is a private (non-routable) IP address.
 * Works for IPv4 and IPv6, including bracketed and IPv4-mapped forms.
 *
 * Uses ipaddr.js with range() !== 'unicast' — the same approach Next.js
 * takes (via packages/next/src/server/is-private-ip.ts). This covers all
 * IETF non-unicast ranges (CGNAT, benchmarking, multicast, reserved,
 * teredo, documentation, discard, NAT64, etc.) without hand-rolling CIDR
 * prefix checks that are easy to get wrong.
 *
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/is-private-ip.ts
 */
export function isPrivateIp(ip: string): boolean {
  // Strip IPv6 brackets so ipaddr.js can parse the raw address.
  if (ip.startsWith("[") && ip.endsWith("]")) {
    ip = ip.slice(1, -1);
  }

  // Hostnames are the common case. Every IPv4 form ipaddr.js accepts
  // (dotted, decimal, octal, hex) uses only these characters, and IPv6
  // always contains ":". Skip the parse (which throws for hostnames, and
  // exceptions are expensive in the render path) when neither holds.
  if (!ip.includes(":") && !IPV4_LITERAL_CHARS_RE.test(ip)) {
    return false;
  }

  try {
    const parsed = ipaddr.parse(ip);
    // IPv4-mapped addresses are classified as "ipv4Mapped" by ipaddr.js,
    // not "unicast". We must look at the embedded IPv4 address to decide
    // whether it's private (e.g., ::ffff:127.0.0.1) or public.
    if (parsed instanceof ipaddr.IPv6 && parsed.isIPv4MappedAddress()) {
      return parsed.toIPv4Address().range() !== "unicast";
    }
    return parsed.range() !== "unicast";
  } catch {
    // Not a valid IP address (e.g., a domain name) — not private.
    return false;
  }
}
