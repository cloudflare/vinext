import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { getDocumentGlobal } from "../packages/vinext/src/utils/document-global.js";

describe("getDocumentGlobal", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("stays with the script's document when window becomes the next document's", () => {
    const ownDocument = {};
    vi.stubGlobal("document", ownDocument);
    vi.stubGlobal("window", { document: ownDocument });
    expect(getDocumentGlobal()).toBe(ownDocument);

    // What a script of a document that was left sees in WebKit.
    vi.stubGlobal("window", { document: {} });
    expect(getDocumentGlobal()).toBe(ownDocument);
  });

  it("is the global object on the server, also with a polyfilled document", () => {
    expect(getDocumentGlobal()).toBe(globalThis);

    vi.stubGlobal("document", {});
    expect(getDocumentGlobal()).toBe(globalThis);
  });
});
