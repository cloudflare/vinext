import { describe, expect, it } from "vite-plus/test";
import { serverStylesheetModuleId } from "../packages/vinext/src/client/dev-server-css-dedupe.js";

// The id has to equal the `data-vite-dev-id` Vite gives the client copy of the
// same file, or the copy keeps applying (see tests/e2e/app-router/layout-owned-css.spec.ts).
describe("serverStylesheetModuleId", () => {
  it("maps a root-relative href to the file under the root", () => {
    expect(serverStylesheetModuleId("/app/page/global.css", "/project", "/")).toBe(
      "/project/app/page/global.css",
    );
    expect(serverStylesheetModuleId("/app/global.css", "C:/project/", "/")).toBe(
      "C:/project/app/global.css",
    );
  });

  it("drops the HMR timestamp, hash and base, and decodes the path", () => {
    expect(
      serverStylesheetModuleId(
        "http://127.0.0.1:5173/docs/app/my%20styles.css?t=1797638410165#x",
        "/project",
        "/docs/",
      ),
    ).toBe("/project/app/my styles.css");
    // Vite's config.base stays encoded.
    expect(serverStylesheetModuleId("/docs%20x/app/global.css", "/project", "/docs%20x/")).toBe(
      "/project/app/global.css",
    );
  });

  it("keeps the import's own query, which Vite keeps in the module id", () => {
    expect(serverStylesheetModuleId("/app/page/query.css?cache=shared", "/project", "/")).toBe(
      "/project/app/page/query.css?cache=shared",
    );
    expect(
      serverStylesheetModuleId("/app/page/query.css?cache=shared&t=1797638410165", "/project", "/"),
    ).toBe("/project/app/page/query.css?cache=shared");
    expect(
      serverStylesheetModuleId(
        "/@fs/home/me/shared/query.css?t=1797638410165&cache=shared",
        "/project",
        "/",
      ),
    ).toBe("/home/me/shared/query.css?cache=shared");
    // Only Vite's 13-digit timestamp is dropped, and decodeURI keeps %26.
    expect(serverStylesheetModuleId("/app/page/query.css?t=123", "/project", "/")).toBe(
      "/project/app/page/query.css?t=123",
    );
    expect(serverStylesheetModuleId("/app/page/query.css?theme=a%26b", "/project", "/")).toBe(
      "/project/app/page/query.css?theme=a%26b",
    );
    // The rest of the query is kept as written, empty separators included.
    expect(
      serverStylesheetModuleId(
        "/app/page/query.css?cache=shared&&mode=dark&t=1797638410165",
        "/project",
        "/",
      ),
    ).toBe("/project/app/page/query.css?cache=shared&&mode=dark");
  });

  it("unwraps a virtual module's /@id/ href to its id, as Vite does", () => {
    expect(serverStylesheetModuleId("/@id/__x00__virtual.css", "/project", "/")).toBe(
      "\0virtual.css",
    );
    expect(
      serverStylesheetModuleId(
        "/docs/@id/__x00__virtual:theme.css?t=1797638410165",
        "/project",
        "/docs/",
      ),
    ).toBe("\0virtual:theme.css");
  });

  it("maps /@fs/ hrefs to the absolute file, on POSIX and on Windows", () => {
    expect(serverStylesheetModuleId("/@fs/home/me/shared/global.css", "/project", "/")).toBe(
      "/home/me/shared/global.css",
    );
    expect(serverStylesheetModuleId("/@fs/C:/shared/global.css", "C:/project", "/")).toBe(
      "C:/shared/global.css",
    );
  });
});
