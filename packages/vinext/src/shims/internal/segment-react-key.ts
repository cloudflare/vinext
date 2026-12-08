/**
 * React keys for App Router segments.
 *
 * A segment's state key names a dynamic segment with its value, as
 * `slug|hello|d` (`app-page-segment-state.ts`), alone or inside the JSON
 * arrays that key a route, a template or a BFCache entry. The browser keys
 * segments by those concrete values, so a navigation to another param value
 * remounts the segment's state and one to the same value keeps it.
 *
 * The server can't. A fallback shell is prerendered before its params are
 * known, with placeholder values (`slug|%5Bslug%5D|d`), and a request resumes
 * it with its own. React finds the shell's suspended subtrees by their key
 * path, so a key that holds a value differs between the prelude and the
 * resume, and React gives up on the shell and renders those subtrees on the
 * client. During SSR and resume the key is therefore structural: the param's
 * name and type, `slug|d`, the same before and after the values are known.
 * React keys are not part of the HTML, so hydration doesn't see the
 * difference.
 *
 * Ported from Next.js (vercel/next.js#98944):
 * packages/next/src/client/components/router-reducer/create-segment-key.ts
 * (server) and create-segment-key.browser.ts (browser), which
 * build/browser-variant-modules.ts swaps per bundle.
 */

// `name|value|type`. A param name never holds `|`, and the type ends the
// token, so the value between them may hold anything.
const DYNAMIC_SEGMENT_STATE_TOKEN_RE = /^([^|"[\]]+)\|.*\|(d|c|oc)$/s;

function toStructuralToken(token: string): string {
  const match = DYNAMIC_SEGMENT_STATE_TOKEN_RE.exec(token);
  if (match) return `${match[1]}|${match[2]}`;
  if (!token.startsWith("[")) return token;
  let parts: unknown;
  try {
    parts = JSON.parse(token);
  } catch {
    return token;
  }
  if (!Array.isArray(parts)) return token;
  let changed = false;
  const structural = parts.map((part: unknown) => {
    if (typeof part !== "string") return part;
    const next = toStructuralToken(part);
    if (next !== part) changed = true;
    return next;
  });
  return changed ? JSON.stringify(structural) : token;
}

/**
 * A segment state key with every dynamic segment's value left out, at any
 * depth of the JSON arrays it may be nested in.
 */
export function toStructuralSegmentStateKey(stateKey: string): string {
  return toStructuralToken(stateKey);
}

/**
 * The React key for a segment state key: structural on the server (SSR,
 * prerender and resume), concrete in the browser.
 */
export function getSegmentReactKey(stateKey: string): string;
export function getSegmentReactKey(stateKey: string | undefined): string | undefined;
export function getSegmentReactKey(stateKey: string | undefined): string | undefined {
  if (stateKey === undefined || typeof window !== "undefined") return stateKey;
  return toStructuralToken(stateKey);
}
