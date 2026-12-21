import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toSlash } from "pathslash";
import { describe, expect, it } from "vite-plus/test";
import {
  createMetadataRouteEntriesSource,
  createMetadataRouteEntryData,
  createMetadataRouteEntrySource,
} from "../packages/vinext/src/server/metadata-route-build-data.js";
import type { MetadataFileRoute } from "../packages/vinext/src/server/metadata-routes.js";

const imagePath = path.resolve("tests/fixtures/images/test-4x3.png");

function createRoute(route: Partial<MetadataFileRoute>): MetadataFileRoute {
  return {
    type: "opengraph-image",
    isDynamic: false,
    filePath: imagePath,
    routePrefix: "",
    routeSegments: [],
    servedUrl: "/opengraph-image.png",
    contentType: "image/png",
    ...route,
  };
}

describe("metadata route build data", () => {
  it("embeds static image route data with content hash, dimensions, alt text, and base64", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-metadata-route-"));
    const altFilePath = path.join(tempDir, "opengraph-image.alt.txt");
    fs.writeFileSync(altFilePath, "Static OG alt");

    const route = createRoute({
      altFilePath,
      routePrefix: "/blog",
      routeSegments: ["blog"],
      servedUrl: "/blog/opengraph-image.png",
    });

    const entryData = createMetadataRouteEntryData(route);

    expect(entryData.contentHash).toMatch(/^[a-f0-9]{16}$/);
    expect(entryData.fileDataBase64).toBe(fs.readFileSync(imagePath).toString("base64"));
    expect(entryData.headData).toEqual({
      kind: "openGraph",
      href: `/blog/opengraph-image.png?${entryData.contentHash}`,
      type: "image/png",
      width: 4,
      height: 3,
      alt: "Static OG alt",
    });
  });

  it("uses any sizes for static svg icon routes", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-metadata-route-"));
    const svgPath = path.join(tempDir, "icon.svg");
    fs.writeFileSync(
      svgPath,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path d="M0 0h32v32H0z"/></svg>',
    );

    const entryData = createMetadataRouteEntryData(
      createRoute({
        type: "icon",
        filePath: svgPath,
        servedUrl: "/icon.svg",
        contentType: "image/svg+xml",
      }),
    );

    expect(entryData.headData).toEqual({
      kind: "icon",
      href: `/icon.svg?${entryData.contentHash}`,
      type: "image/svg+xml",
      sizes: "any",
    });
  });

  it("builds favicon head data from static image dimensions", () => {
    const entryData = createMetadataRouteEntryData(
      createRoute({
        type: "favicon",
        servedUrl: "/favicon.ico",
        contentType: "image/x-icon",
      }),
    );

    expect(entryData.headData).toEqual({
      kind: "favicon",
      href: `/favicon.ico?${entryData.contentHash}`,
      type: "image/x-icon",
      sizes: "4x3",
    });
  });

  it("does not read image dimensions for static non-image metadata routes", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-metadata-route-"));
    const robotsPath = path.join(tempDir, "robots.txt");
    fs.writeFileSync(robotsPath, "User-Agent: *\nDisallow:");

    const entryData = createMetadataRouteEntryData(
      createRoute({
        type: "robots",
        filePath: robotsPath,
        servedUrl: "/robots.txt",
        contentType: "text/plain",
      }),
    );

    expect(entryData.headData).toBeNull();
    expect(entryData.fileDataBase64).toBe(fs.readFileSync(robotsPath).toString("base64"));
  });

  it("omits alt text when no static alt file is present", () => {
    const entryData = createMetadataRouteEntryData(
      createRoute({
        type: "twitter-image",
        servedUrl: "/twitter-image.png",
      }),
    );

    expect(entryData.headData).toEqual({
      kind: "twitter",
      href: `/twitter-image.png?${entryData.contentHash}`,
      type: "image/png",
      width: 4,
      height: 3,
      alt: undefined,
    });
  });

  it("fails with a path-specific error when a metadata file cannot be read", () => {
    const missingPath = path.join(os.tmpdir(), "vinext-missing-metadata-file.png");

    expect(() =>
      createMetadataRouteEntryData(
        createRoute({
          filePath: missingPath,
          servedUrl: "/missing/opengraph-image.png",
        }),
      ),
    ).toThrow(
      `[vinext] Failed to read metadata route file ${missingPath} for /missing/opengraph-image.png`,
    );
  });

  // Turbopack's ImageProcessingIssue: the file, then "Processing image failed",
  // then the failed step, with the decoder's error as the cause.
  // https://github.com/vercel/next.js/blob/canary/turbopack/crates/turbopack-image/src/process/mod.rs
  it("fails with Turbopack's image processing issue when an image cannot be decoded", () => {
    const projectRoot = path.resolve("tests/fixtures/app-metadata-invalid-image-file");
    const faviconPath = path.join(projectRoot, "app/favicon.ico");

    let error: unknown;
    try {
      createMetadataRouteEntryData(
        createRoute({
          type: "favicon",
          filePath: faviconPath,
          servedUrl: "/favicon.ico",
          contentType: "image/x-icon",
        }),
        projectRoot,
      );
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "./app/favicon.ico\nProcessing image failed\nunable to decode image data",
    );
    expect((error as Error).cause).toBeInstanceOf(Error);
  });

  it("names the absolute file without a project root", () => {
    const faviconPath = path.resolve(
      "tests/fixtures/app-metadata-invalid-image-file/app/favicon.ico",
    );

    expect(() =>
      createMetadataRouteEntryData(
        createRoute({
          type: "favicon",
          filePath: faviconPath,
          servedUrl: "/favicon.ico",
          contentType: "image/x-icon",
        }),
      ),
    ).toThrow(`${toSlash(faviconPath)}\nProcessing image failed\nunable to decode image data`);
  });

  it("fails with Turbopack's svg issue when an svg icon has no dimensions", () => {
    const projectRoot = path.resolve("tests/fixtures");

    expect(() =>
      createMetadataRouteEntryData(
        createRoute({
          type: "icon",
          filePath: path.join(projectRoot, "images/invalid-dimensions.svg"),
          servedUrl: "/icon.svg",
          contentType: "image/svg+xml",
        }),
        projectRoot,
      ),
    ).toThrow(
      "./images/invalid-dimensions.svg\nProcessing image failed\nFailed to parse svg source code for image dimensions",
    );
  });

  // Turbopack's `get_meta_data` reads an SVG as UTF-8 before parsing it. The
  // fixture's markup has dimensions image-size reads (10x20) and one 0xff
  // byte, so the UTF-8 check has to run before image-size.
  it("fails with Turbopack's utf-8 issue when an svg icon is not valid utf-8", () => {
    const projectRoot = path.resolve("tests/fixtures");

    let error: unknown;
    try {
      createMetadataRouteEntryData(
        createRoute({
          type: "icon",
          filePath: path.join(projectRoot, "images/invalid-utf8.svg"),
          servedUrl: "/icon.svg",
          contentType: "image/svg+xml",
        }),
        projectRoot,
      );
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "./images/invalid-utf8.svg\nProcessing image failed\nInput image is not valid utf-8",
    );
    // The fatal UTF-8 decode's error, as canary keeps its `Utf8Error`.
    expect((error as Error).cause).toBeInstanceOf(TypeError);
  });

  it("serializes dynamic metadata route entries with module and pattern wiring", () => {
    const route = createRoute({
      type: "sitemap",
      isDynamic: true,
      routePrefix: "/docs/[section]",
      routeSegments: ["docs", "[section]"],
      servedUrl: "/docs/[section]/sitemap.xml",
      contentType: "application/xml",
    });

    const entryData = createMetadataRouteEntryData(route);
    const source = createMetadataRouteEntrySource({
      entryData,
      moduleName: "__metadataRouteModule",
      patternParts: ["docs", ":section", "sitemap.xml"],
    });

    expect(entryData.headData).toBeUndefined();
    expect(entryData.fileDataBase64).toBeUndefined();
    expect(source).toContain('type: "sitemap"');
    expect(source).toContain('routePrefix: "/docs/[section]"');
    expect(source).toContain('servedUrl: "/docs/[section]/sitemap.xml"');
    expect(source).toContain("module: __metadataRouteModule");
    expect(source).toContain('patternParts: ["docs",":section","sitemap.xml"]');
  });

  it("builds metadata route entry sources with module names and dynamic pattern parts", () => {
    const route = createRoute({
      type: "opengraph-image",
      isDynamic: true,
      routePrefix: "/shop/[...slug]",
      routeSegments: ["shop", "[...slug]"],
      servedUrl: "/shop/[...slug]/opengraph-image",
    });

    const entries = createMetadataRouteEntriesSource(
      [route],
      new Map([[imagePath, "__metadataImageModule"]]),
    );

    expect(entries).toHaveLength(1);
    expect(entries[0]).toContain("module: __metadataImageModule");
    expect(entries[0]).toContain('patternParts: ["shop",":slug+","opengraph-image"]');
  });

  it("fails when a dynamic metadata route has not been registered for import", () => {
    const route = createRoute({
      type: "opengraph-image",
      isDynamic: true,
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/opengraph-image",
    });

    expect(() => createMetadataRouteEntriesSource([route], new Map())).toThrow(
      `[vinext] Missing generated module import for dynamic metadata route ${imagePath}`,
    );
  });
});
