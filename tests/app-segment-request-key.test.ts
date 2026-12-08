import { describe, expect, it } from "vite-plus/test";
import {
  appendSegmentRequestKeyPart,
  createSegmentRequestKeyPart,
  createSegmentRequestKeyPartFromFolderName,
  decodeSegmentKeyValue,
  decodeSegmentRequestKeyAsTreePath,
  encodeSegmentKeyValue,
  encodeTreePathAsSegmentRequestKey,
  getSegmentParam,
  isFullSegmentPayloadCopy,
  parseSegmentPrefetchHeader,
  parseSegmentRequestKeyPart,
  toSegmentPrefetchHeader,
} from "../packages/vinext/src/server/app-segment-request-key.js";

// Expected values follow Next.js 16.4.6
// shared/lib/segment-cache/segment-value-encoding.ts: simple values stay as
// they are, anything else is `!` + base64url (no padding) of `btoa(value)`.
describe("segment request key values", () => {
  it.each([
    ["teamSlug", "teamSlug"],
    ["a-b_c@d", "a-b_c@d"],
    ["__PAGE__", "__PAGE__"],
    ["(domains)", "!KGRvbWFpbnMp"],
    ["(.)photo", "!KC4pcGhvdG8"],
    ["(__SLOT__)", "!KF9fU0xPVF9fKQ"],
    ["a.b", "!YS5i"],
    // `?>?` is `Pz4/` in base64: the `/` becomes `_`.
    ["?>?", "!Pz4_"],
    ["ü", "!_A"],
  ])("encodes %j as %j", (value, encoded) => {
    expect(encodeSegmentKeyValue(value)).toBe(encoded);
    expect(decodeSegmentKeyValue(encoded)).toBe(value);
  });

  it("encodes the base64url of the exact btoa output, with no padding", () => {
    for (const value of ["a.", "a.b", "a.bc", "a.bcd", "(group)"]) {
      const expected =
        "!" + btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      expect(encodeSegmentKeyValue(value)).toBe(expected);
    }
  });

  it("encodes values Next.js's btoa rejects as `!!` + UTF-8 base64url, and decodes them", () => {
    expect(() => btoa("日本")).toThrow();
    const encoded = encodeSegmentKeyValue("日本");
    expect(encoded.startsWith("!!")).toBe(true);
    expect(encoded).toMatch(/^!![A-Za-z0-9\-_]+$/);
    expect(decodeSegmentKeyValue(encoded)).toBe("日本");
  });

  it("rejects malformed encoded values", () => {
    expect(decodeSegmentKeyValue("!a+b")).toBeNull();
    expect(decodeSegmentKeyValue("a.b")).toBeNull();
    expect(decodeSegmentKeyValue("!!_w")).toBeNull();
  });
});

describe("segment params from folder names", () => {
  it.each([
    ["[id]", { paramName: "id", paramType: "d" }],
    ["[...slug]", { paramName: "slug", paramType: "c" }],
    ["[[...slug]]", { paramName: "slug", paramType: "oc" }],
    ["(.)[id]", { paramName: "id", paramType: "di(.)" }],
    ["(..)[id]", { paramName: "id", paramType: "di(..)" }],
    ["(..)(..)[id]", { paramName: "id", paramType: "di(..)(..)" }],
    ["(...)[id]", { paramName: "id", paramType: "di(...)" }],
    ["(.)[...slug]", { paramName: "slug", paramType: "ci(.)" }],
    ["(..)[...slug]", { paramName: "slug", paramType: "ci(..)" }],
    ["(..)(..)[...slug]", { paramName: "slug", paramType: "ci(..)(..)" }],
    ["(...)[...slug]", { paramName: "slug", paramType: "ci(...)" }],
    // Next.js drops the marker for an optional catch-all.
    ["(.)[[...slug]]", { paramName: "slug", paramType: "oc" }],
  ])("reads %s", (folderName, param) => {
    expect(getSegmentParam(folderName)).toEqual(param);
  });

  it("returns null for static folders", () => {
    expect(getSegmentParam("settings")).toBeNull();
    expect(getSegmentParam("(group)")).toBeNull();
    expect(getSegmentParam("(.)photo")).toBeNull();
  });
});

describe("segment request key parts", () => {
  it("encodes FlightRouterState segments as Next.js does, without the param value", () => {
    expect(createSegmentRequestKeyPart(["teamSlug", "acme", "d"])).toBe("$d$teamSlug");
    expect(createSegmentRequestKeyPart(["teamSlug", "globex", "d"])).toBe("$d$teamSlug");
    expect(createSegmentRequestKeyPart(["slug", "a/b", "c"])).toBe("$c$slug");
    expect(createSegmentRequestKeyPart(["slug", "", "oc"])).toBe("$oc$slug");
    expect(createSegmentRequestKeyPart(["id", "1", "di(.)"])).toBe("$di(.)$id");
    expect(createSegmentRequestKeyPart(["slug", "x", "ci(..)(..)"])).toBe("$ci(..)(..)$slug");
    expect(createSegmentRequestKeyPart(["my.param", "x", "d"])).toBe("$d$!bXkucGFyYW0");
    expect(createSegmentRequestKeyPart("__PAGE__")).toBe("__PAGE__");
    expect(createSegmentRequestKeyPart("__DEFAULT__")).toBe("__DEFAULT__");
    expect(createSegmentRequestKeyPart("/_not-found")).toBe("_not-found");
    expect(createSegmentRequestKeyPart("(group)")).toBe("!KGdyb3VwKQ");
  });

  it("appends children without a slot part and other slots as @slot/part", () => {
    expect(appendSegmentRequestKeyPart("", "children", "$d$teamSlug")).toBe("/$d$teamSlug");
    expect(appendSegmentRequestKeyPart("/a", "children", "__PAGE__")).toBe("/a/__PAGE__");
    expect(appendSegmentRequestKeyPart("/a", "modal", "__DEFAULT__")).toBe(
      "/a/@modal/__DEFAULT__",
    );
    expect(appendSegmentRequestKeyPart("/a", "my.slot", "__PAGE__")).toBe(
      "/a/@!bXkuc2xvdA/__PAGE__",
    );
  });

  it.each([
    ["[teamSlug]", "$d$teamSlug"],
    ["[...slug]", "$c$slug"],
    ["[[...slug]]", "$oc$slug"],
    ["(.)[id]", "$di(.)$id"],
    ["(..)[...slug]", "$ci(..)$slug"],
    ["(domains)", "!KGRvbWFpbnMp"],
    ["settings", "settings"],
    ["@modal", "@modal"],
    ["@my.slot", "@!bXkuc2xvdA"],
    ["__DEFAULT__", "__DEFAULT__"],
    ["_not-found", "_not-found"],
  ])("maps the folder %s to %s and back", (folderName, part) => {
    expect(createSegmentRequestKeyPartFromFolderName(folderName)).toBe(part);
    expect(parseSegmentRequestKeyPart(part)).toBe(folderName);
  });

  it("rejects malformed parts", () => {
    expect(parseSegmentRequestKeyPart("$x$id")).toBeNull();
    expect(parseSegmentRequestKeyPart("$d")).toBeNull();
    expect(parseSegmentRequestKeyPart("$d$")).toBeNull();
    expect(parseSegmentRequestKeyPart("@")).toBeNull();
    expect(parseSegmentRequestKeyPart("")).toBeNull();
    expect(parseSegmentRequestKeyPart("[teamSlug]")).toBeNull();
  });
});

describe("tree paths as segment request keys", () => {
  it.each([
    ["/", ""],
    ["/[teamSlug]", "/$d$teamSlug"],
    ["/[teamSlug]/[project]", "/$d$teamSlug/$d$project"],
    [
      "/[teamSlug]/[project]/(domains)/settings",
      "/$d$teamSlug/$d$project/!KGRvbWFpbnMp/settings",
    ],
    ["/docs/[[...slug]]", "/docs/$oc$slug"],
    ["/shop/[...slug]", "/shop/$c$slug"],
    ["/feed/@modal/(.)[id]", "/feed/@modal/$di(.)$id"],
  ])("encodes %s as %j and back", (treePath, key) => {
    expect(encodeTreePathAsSegmentRequestKey(treePath)).toBe(key);
    expect(decodeSegmentRequestKeyAsTreePath(key)).toBe(treePath);
  });

  it("never puts a bracket or a percent-encoded bracket in a key", () => {
    const key = encodeTreePathAsSegmentRequestKey("/[teamSlug]/[project]/[[...rest]]");
    expect(key).not.toMatch(/[[\]%]/);
  });

  it("builds the same key as appending Next.js parts segment by segment", () => {
    const segments = [["teamSlug", "acme", "d"], ["project", "x", "d"], "(domains)"] as const;
    let key = "";
    for (const segment of segments) {
      key = appendSegmentRequestKeyPart(key, "children", createSegmentRequestKeyPart(segment));
    }
    expect(encodeTreePathAsSegmentRequestKey("/[teamSlug]/[project]/(domains)")).toBe(key);
  });

  it("rejects keys that are not tree paths", () => {
    expect(decodeSegmentRequestKeyAsTreePath("$d$x")).toBeNull();
    expect(decodeSegmentRequestKeyAsTreePath("/[x]")).toBeNull();
    expect(decodeSegmentRequestKeyAsTreePath("/a//b")).toBeNull();
  });
});

describe("Next-Router-Segment-Prefetch header", () => {
  it("sends the root as /_index and every other key as is", () => {
    expect(toSegmentPrefetchHeader("")).toBe("/_index");
    expect(toSegmentPrefetchHeader("/$d$teamSlug")).toBe("/$d$teamSlug");
    expect(toSegmentPrefetchHeader("/_head")).toBe("/_head");
  });

  it.each([
    ["/_tree", { kind: "tree" }],
    ["/_full", { kind: "full" }],
    ["/_head", { kind: "head" }],
    ["/_index", { kind: "segment", requestKey: "" }],
    ["/$d$teamSlug/$d$project", { kind: "segment", requestKey: "/$d$teamSlug/$d$project" }],
    ["/a/@modal/__DEFAULT__", { kind: "segment", requestKey: "/a/@modal/__DEFAULT__" }],
    ["/_not-found", { kind: "segment", requestKey: "/_not-found" }],
  ])("reads %s", (header, target) => {
    expect(parseSegmentPrefetchHeader(header)).toEqual(target);
  });

  it("rejects values Next.js never sends", () => {
    expect(parseSegmentPrefetchHeader("")).toBeNull();
    expect(parseSegmentPrefetchHeader("$d$x")).toBeNull();
    expect(parseSegmentPrefetchHeader("/[teamSlug]")).toBeNull();
    expect(parseSegmentPrefetchHeader("/%5BteamSlug%5D")).toBeNull();
  });
});

describe("isFullSegmentPayloadCopy", () => {
  const bytes = (text: string) => new TextEncoder().encode(text);

  it("is true only for a `/_full` with the payload's bytes", () => {
    expect(isFullSegmentPayloadCopy("/_full", bytes("payload"), bytes("payload"))).toBe(true);
    expect(isFullSegmentPayloadCopy("/_full", bytes("payload"), bytes("payloaD"))).toBe(false);
    expect(isFullSegmentPayloadCopy("/_full", bytes("pay"), bytes("payload"))).toBe(false);
    // Another key with the payload's bytes is that segment's own response.
    expect(isFullSegmentPayloadCopy("/_tree", bytes("payload"), bytes("payload"))).toBe(false);
    expect(isFullSegmentPayloadCopy("/_full", bytes(""), bytes(""))).toBe(true);
  });

  it("compares the views' own bytes, whatever buffer they sit in", () => {
    const shared = bytes("xxpayloadyy");
    const view = shared.subarray(2, 9);
    expect(isFullSegmentPayloadCopy("/_full", view, bytes("payload").buffer)).toBe(true);
    expect(isFullSegmentPayloadCopy("/_full", Buffer.from("payload"), view)).toBe(true);
    expect(isFullSegmentPayloadCopy("/_full", shared.buffer, bytes("payload"))).toBe(false);
  });
});
