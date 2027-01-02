// Ported from Next.js: test/e2e/app-dir/proxy-missing-export (named-middleware export).
// A proxy file must export `proxy` or a default function; `middleware` is the old name.
export function middleware() {
  return new Response("unreachable");
}
