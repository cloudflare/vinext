/**
 * Next.js's NextURL reports every loopback hostname as `localhost`
 * (`REGEX_LOCALHOST_HOSTNAME` and `parseURL` in
 * packages/next/src/server/web/next-url.ts), so middleware sees
 * `request.nextUrl` and `request.url` on `localhost` when the request was made
 * to 127.0.0.1 or [::1].
 */
const REGEX_LOCALHOST_HOSTNAME =
  /^(?:127(?:\.(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)){3}|\[::1\]|localhost)$/;

/** Whether NextURL reports this hostname as `localhost`. */
export function isLocalhostHostname(hostname: string): boolean {
  return REGEX_LOCALHOST_HOSTNAME.test(hostname);
}

/**
 * The URL's host when NextURL would report it as `localhost`. Framework-made
 * NextRequests hand it to NextURL as the requested host, so an i18n domain
 * such as `127.0.0.1` still matches, as the request's Host header does on
 * Next.js.
 */
export function loopbackRequestHost(url: string): string | undefined {
  const parsed = new URL(url);
  return REGEX_LOCALHOST_HOSTNAME.test(parsed.hostname) ? parsed.host : undefined;
}

/** Parse a URL as NextURL does, with a loopback hostname as `localhost`. */
export function parseLocalhostURL(url: string | URL, base?: string | URL): URL {
  const parsed = new URL(String(url), base && String(base));
  if (REGEX_LOCALHOST_HOSTNAME.test(parsed.hostname)) {
    parsed.hostname = "localhost";
  }
  return parsed;
}

/**
 * The URL's origin, with a loopback hostname as `localhost`. Next.js compares
 * a middleware redirect or rewrite with the request as two NextURLs, so a URL
 * built from `request.url` stays on the request's origin.
 */
export function localhostOrigin(url: URL): string {
  if (!REGEX_LOCALHOST_HOSTNAME.test(url.hostname)) return url.origin;
  return `${url.protocol}//localhost${url.port ? `:${url.port}` : ""}`;
}

/**
 * The URL's host (with its port), with a loopback hostname as `localhost`, as
 * NextURL's `host` reports it. Next.js formats a middleware redirect or
 * rewrite as a NextURL when this matches the request's.
 */
export function localhostHost(url: URL): string {
  if (!REGEX_LOCALHOST_HOSTNAME.test(url.hostname)) return url.host;
  return url.port ? `localhost:${url.port}` : "localhost";
}
