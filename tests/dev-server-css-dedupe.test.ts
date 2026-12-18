import { describe, expect, it } from "vite-plus/test";
import { serverStylesheetModuleId } from "../packages/vinext/src/client/dev-server-css-dedupe.js";

// The id has to equal the `data-vite-dev-id` Vite gives the client copy of the
// same file, or the copy keeps applying (see tests/e2e/app-router/next-dynamic-css.spec.ts).
describe("serverStylesheetModuleId", () => {
  it("maps a root-relative href to the file under the root", () => {
    expect(serverStylesheetModuleId("/app/page/global.css", "/project", "/")).toBe(
      "/project/app/page/global.css",
    );
    expect(serverStylesheetModuleId("/app/global.css", "C:/project/", "/")).toBe(
      "C:/project/app/global.css",
    );
  });

  it("drops the query, hash and base, and decodes the path", () => {
    expect(
      serverStylesheetModuleId("/docs/app/my%20styles.css?t=123#x", "/project", "/docs/"),
    ).toBe("/project/app/my styles.css");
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
