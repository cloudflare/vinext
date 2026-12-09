import {
  decodeSegmentRequestKeyAsTreePath,
  encodeTreePathAsSegmentRequestKey,
} from "./app-segment-request-key.js";

/**
 * The tree path of a layout, template or slot id as it travels: each folder
 * name as its Next.js segment request key part (`/[teamSlug]/(group)` →
 * `/$d$teamSlug/!KGdyb3VwKQ`), the root as `/`. A pattern name like
 * `[teamSlug]` never reaches a payload, so a segment response is the same
 * bytes for every param value, as Next.js's are (segment-value-encoding.ts),
 * and an id names the same segment as its segment-cache key.
 */
export function encodeAppElementsWireTreePath(treePath: string): string {
  const key = encodeTreePathAsSegmentRequestKey(treePath);
  return key === "" ? "/" : key;
}

/** Inverse of `encodeAppElementsWireTreePath`; null for a malformed path. */
export function decodeAppElementsWireTreePath(wireTreePath: string): string | null {
  if (wireTreePath === "/") return "/";
  return decodeSegmentRequestKeyAsTreePath(wireTreePath);
}

/** Encode and validate the lightweight AppElements slot identity wire shape. */
export function createAppElementsWireSlotId(slotName: string, treePath: string): string {
  return `slot:${slotName}:${encodeAppElementsWireTreePath(treePath)}`;
}

export function createAppElementsWireLayoutId(treePath: string): string {
  return `layout:${encodeAppElementsWireTreePath(treePath)}`;
}

export function createAppElementsWireTemplateId(treePath: string): string {
  return `template:${encodeAppElementsWireTreePath(treePath)}`;
}

/**
 * The layout id of a tree path already in its wire form, as the client's
 * segment cache holds it (a segment request key, the root as `/`).
 */
export function createAppElementsWireLayoutIdFromWireTreePath(wireTreePath: string): string {
  return `layout:${wireTreePath}`;
}

/** The slot id of an owner tree path already in its wire form. */
export function createAppElementsWireSlotIdFromWireTreePath(
  slotName: string,
  wireTreePath: string,
): string {
  return `slot:${slotName}:${wireTreePath}`;
}

export function isAppElementsWireSlotId(key: string): boolean {
  if (!key.startsWith("slot:")) return false;
  const body = key.slice("slot:".length);
  const separatorIndex = body.indexOf(":");
  return separatorIndex > 0 && body.charCodeAt(separatorIndex + 1) === 0x2f;
}

export type AppElementsWireElementKey =
  | { kind: "layout"; treePath: string }
  | { interceptionContext: string | null; kind: "page"; path: string }
  | { interceptionContext: string | null; kind: "route"; path: string }
  | { kind: "slot"; name: string; treePath: string }
  | { kind: "template"; treePath: string };

function parsePathWithInterception(input: string): {
  interceptionContext: string | null;
  path: string;
} | null {
  const separatorIndex = input.indexOf("\0");
  const path = separatorIndex === -1 ? input : input.slice(0, separatorIndex);
  if (!path.startsWith("/")) return null;
  return {
    interceptionContext: separatorIndex === -1 ? null : input.slice(separatorIndex + 1),
    path,
  };
}

function parseTreePath(input: string): string | null {
  return input.startsWith("/") ? decodeAppElementsWireTreePath(input) : null;
}

export function parseAppElementsWireElementKey(key: string): AppElementsWireElementKey | null {
  if (key.startsWith("route:")) {
    const parsed = parsePathWithInterception(key.slice("route:".length));
    return parsed
      ? { interceptionContext: parsed.interceptionContext, kind: "route", path: parsed.path }
      : null;
  }
  if (key.startsWith("page:")) {
    const parsed = parsePathWithInterception(key.slice("page:".length));
    return parsed
      ? { interceptionContext: parsed.interceptionContext, kind: "page", path: parsed.path }
      : null;
  }
  if (key.startsWith("layout:")) {
    const treePath = parseTreePath(key.slice("layout:".length));
    return treePath ? { kind: "layout", treePath } : null;
  }
  if (key.startsWith("template:")) {
    const treePath = parseTreePath(key.slice("template:".length));
    return treePath ? { kind: "template", treePath } : null;
  }
  if (key.startsWith("slot:")) {
    const body = key.slice("slot:".length);
    const separatorIndex = body.indexOf(":");
    if (separatorIndex <= 0) return null;
    const treePath = parseTreePath(body.slice(separatorIndex + 1));
    return treePath ? { kind: "slot", name: body.slice(0, separatorIndex), treePath } : null;
  }
  return null;
}
