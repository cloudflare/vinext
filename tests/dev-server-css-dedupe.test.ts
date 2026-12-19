import { describe, expect, it } from "vite-plus/test";
import { serverStylesheetModuleIds } from "../packages/vinext/src/client/dev-server-css-dedupe.js";

// One of the ids has to equal the `data-vite-dev-id` Vite gives the client
// copy of the same file, or the copy keeps applying (see
// tests/e2e/app-router/layout-owned-css.spec.ts).
describe("serverStylesheetModuleIds", () => {
  it("maps a root-relative href to the file under the root, or the id itself", () => {
    expect(serverStylesheetModuleIds("/app/page/global.css", "/project", "/")).toEqual([
      "/project/app/page/global.css",
      "/app/page/global.css",
    ]);
    expect(serverStylesheetModuleIds("/app/global.css", "C:/project/", "/")).toEqual([
      "C:/project/app/global.css",
      "/app/global.css",
    ]);
    // plugin-rsc links a virtual module with an absolute-looking id that is
    // neither under the root nor a file at that id.
    expect(serverStylesheetModuleIds("/virtual.css?t=1797638410165", "/project", "/")).toContain(
      "/virtual.css",
    );
  });

  it("drops the HMR timestamp, hash and base, and decodes the path", () => {
    expect(
      serverStylesheetModuleIds(
        "http://127.0.0.1:5173/docs/app/my%20styles.css?t=1797638410165#x",
        "/project",
        "/docs/",
      )[0],
    ).toBe("/project/app/my styles.css");
    // Vite's config.base stays encoded.
    expect(serverStylesheetModuleIds("/docs%20x/app/global.css", "/project", "/docs%20x/")[0]).toBe(
      "/project/app/global.css",
    );
  });

  it("keeps the import's own query, which Vite keeps in the module id", () => {
    expect(serverStylesheetModuleIds("/app/page/query.css?cache=shared", "/project", "/")[0]).toBe(
      "/project/app/page/query.css?cache=shared",
    );
    expect(
      serverStylesheetModuleIds(
        "/app/page/query.css?cache=shared&t=1797638410165",
        "/project",
        "/",
      )[0],
    ).toBe("/project/app/page/query.css?cache=shared");
    expect(
      serverStylesheetModuleIds(
        "/@fs/home/me/shared/query.css?t=1797638410165&cache=shared",
        "/project",
        "/",
      ),
    ).toEqual(["/home/me/shared/query.css?cache=shared"]);
    // Only Vite's 13-digit timestamp is dropped, and decodeURI keeps %26.
    expect(serverStylesheetModuleIds("/app/page/query.css?t=123", "/project", "/")[0]).toBe(
      "/project/app/page/query.css?t=123",
    );
    expect(serverStylesheetModuleIds("/app/page/query.css?theme=a%26b", "/project", "/")[0]).toBe(
      "/project/app/page/query.css?theme=a%26b",
    );
    // The rest of the query is kept as written, empty separators included.
    expect(
      serverStylesheetModuleIds(
        "/app/page/query.css?cache=shared&&mode=dark&t=1797638410165",
        "/project",
        "/",
      )[0],
    ).toBe("/project/app/page/query.css?cache=shared&&mode=dark");
  });

  it("unwraps a virtual module's /@id/ href to its id, as Vite does", () => {
    expect(serverStylesheetModuleIds("/@id/__x00__virtual.css", "/project", "/")).toEqual([
      "\0virtual.css",
    ]);
    expect(
      serverStylesheetModuleIds(
        "/docs/@id/__x00__virtual:theme.css?t=1797638410165",
        "/project",
        "/docs/",
      ),
    ).toEqual(["\0virtual:theme.css"]);
  });

  it("maps /@fs/ hrefs to the absolute file, on POSIX and on Windows", () => {
    expect(serverStylesheetModuleIds("/@fs/home/me/shared/global.css", "/project", "/")).toEqual([
      "/home/me/shared/global.css",
    ]);
    expect(serverStylesheetModuleIds("/@fs/C:/shared/global.css", "C:/project", "/")).toEqual([
      "C:/shared/global.css",
    ]);
  });
});
