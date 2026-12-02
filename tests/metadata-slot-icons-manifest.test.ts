import { describe, expect, it, vi } from "vite-plus/test";
import {
  resolveActiveParallelRouteHeadInputs,
  resolveAppPageHead,
} from "../packages/vinext/src/server/app-page-head.js";
import { resolveHttpAccessFallbackMetadata } from "../packages/vinext/src/server/app-page-http-access-fallback-metadata.js";
import { applyFileBasedMetadata } from "../packages/vinext/src/server/file-based-metadata.js";
import type { MetadataFileRoute } from "../packages/vinext/src/server/metadata-routes.js";
import { renderMetadataToHtml } from "../packages/vinext/src/shims/metadata.js";

function metadataFile(
  type: "favicon" | "icon" | "apple-icon" | "manifest",
  routeSegments: string[],
  servedUrl: string,
  sizes?: string,
): MetadataFileRoute {
  const kind = type === "apple-icon" ? "apple" : type;
  const visibleSegments = routeSegments.filter(
    (segment) => !segment.startsWith("@") && !segment.startsWith("("),
  );
  return {
    type,
    isDynamic: false,
    filePath: `/app/${routeSegments.join("/")}${servedUrl}`,
    routePrefix: visibleSegments.length > 0 ? `/${visibleSegments.join("/")}` : "",
    routeSegments,
    servedUrl,
    contentType: type === "manifest" ? "application/manifest+json" : "image/png",
    headData:
      kind === "manifest"
        ? { kind, href: servedUrl }
        : { kind, href: servedUrl, type: "image/png", sizes },
  };
}

/** A dynamic icon or apple-icon file of a slot, with its own generateImageMetadata. */
function generatedIcon(
  type: "icon" | "apple-icon",
  routeSegments: string[],
  generateImageMetadata: () => unknown,
): MetadataFileRoute {
  const visibleSegments = routeSegments.filter((segment) => !segment.startsWith("@"));
  return {
    type,
    isDynamic: true,
    filePath: `/app/${routeSegments.join("/")}/${type}.tsx`,
    routePrefix: `/${visibleSegments.join("/")}`,
    routeSegments,
    servedUrl: `/${[...visibleSegments, type].join("/")}`,
    contentType: "image/png",
    module: { default: () => null, generateImageMetadata },
  };
}

/**
 * The head of a page at `routeSegments` whose deepest layout owns an @alpha
 * and a @beta slot, each rendering its own page.
 */
async function resolveHead(options: {
  routeSegments: string[];
  layoutTreePositions: number[];
  layoutModules: Record<string, unknown>[];
  metadataRoutes: MetadataFileRoute[];
  slots?: string[];
  /** Slots that match nothing here and render their default. */
  unmatchedSlots?: string[];
}): Promise<string> {
  const { routeSegments, layoutTreePositions } = options;
  const params = {};
  const slotNames = options.slots ?? ["alpha", "beta"];
  const parallelRoutes = resolveActiveParallelRouteHeadInputs({
    layoutTreePositions,
    params,
    routeSegments,
    slots: Object.fromEntries(
      slotNames.map((name) => [
        name,
        {
          layoutIndex: layoutTreePositions.length - 1,
          page: options.unmatchedSlots?.includes(name) ? null : { metadata: {} },
          routeSegments: options.unmatchedSlots?.includes(name) ? null : [],
        },
      ]),
    ),
  }).map((input) => input.head);
  const pathname = `/${routeSegments.filter((segment) => !segment.startsWith("(")).join("/")}`;
  const result = await resolveAppPageHead<Record<string, unknown>>({
    applyFileBasedMetadata,
    layoutModules: options.layoutModules,
    layoutTreePositions,
    metadataRoutes: options.metadataRoutes,
    pageModule: { metadata: { title: "Page" } },
    parallelRoutes,
    params,
    pathname,
    routePath: pathname,
    routeSegments,
  });
  return renderMetadataToHtml(result.metadata as never);
}

// Next.js 16.2.7 (`next build --webpack` and Turbopack) renders, for
// app/dashboard/{layout,page}.js with @alpha and @beta slots that each have
// icon.png and apple-icon.png, only @beta's icon and apple-touch-icon links.
// mergeStaticMetadata (lib/metadata/resolve-metadata.ts) assigns
// leafSegmentStaticIcons.icon / .apple with each loader-tree item's own files,
// so the last item (children, then the slots) wins, and accumulateMetadata
// adds them only when no `icons` metadata was resolved.
describe("icon files of several loader-tree items", () => {
  const dashboard = {
    routeSegments: ["dashboard"],
    layoutTreePositions: [0, 1],
  };

  it("keeps only the later slot's icon and apple-icon", async () => {
    const html = await resolveHead({
      ...dashboard,
      layoutModules: [{ metadata: {} }, { metadata: {} }],
      metadataRoutes: [
        metadataFile("icon", ["dashboard", "@alpha"], "/dashboard/alpha-icon.png", "16x16"),
        metadataFile("icon", ["dashboard", "@beta"], "/dashboard/beta-icon.png", "32x32"),
        metadataFile("apple-icon", ["dashboard", "@alpha"], "/dashboard/alpha-apple.png", "48x48"),
        metadataFile("apple-icon", ["dashboard", "@beta"], "/dashboard/beta-apple.png", "64x64"),
      ],
    });

    expect(html).toContain(
      '<link rel="icon" href="/dashboard/beta-icon.png" type="image/png" sizes="32x32">',
    );
    expect(html).toContain(
      '<link rel="apple-touch-icon" href="/dashboard/beta-apple.png" type="image/png" sizes="64x64">',
    );
    expect(html).not.toContain("alpha-icon.png");
    expect(html).not.toContain("alpha-apple.png");
  });

  it("picks the icon and the apple-icon each from the last item that has one", async () => {
    const html = await resolveHead({
      ...dashboard,
      layoutModules: [{ metadata: {} }, { metadata: {} }],
      metadataRoutes: [
        metadataFile("icon", ["dashboard", "@alpha"], "/dashboard/alpha-icon.png"),
        metadataFile("apple-icon", ["dashboard", "@alpha"], "/dashboard/alpha-apple.png"),
        metadataFile("apple-icon", ["dashboard", "@beta"], "/dashboard/beta-apple.png"),
      ],
    });

    expect(html).toContain('<link rel="icon" href="/dashboard/alpha-icon.png"');
    expect(html).toContain('<link rel="apple-touch-icon" href="/dashboard/beta-apple.png"');
    expect(html).not.toContain("alpha-apple.png");
  });

  it("keeps every icon file of the later slot's directory", async () => {
    const html = await resolveHead({
      ...dashboard,
      layoutModules: [{ metadata: {} }, { metadata: {} }],
      metadataRoutes: [
        metadataFile("icon", ["dashboard", "@alpha"], "/dashboard/alpha-icon.png"),
        metadataFile("icon", ["dashboard", "@beta"], "/dashboard/beta-icon.png"),
        metadataFile("icon", ["dashboard", "@beta"], "/dashboard/beta-icon2.png"),
      ],
    });

    expect(html).toContain('<link rel="icon" href="/dashboard/beta-icon.png"');
    expect(html).toContain('<link rel="icon" href="/dashboard/beta-icon2.png"');
    expect(html).not.toContain("alpha-icon.png");
  });

  it("lets a slot's icon replace the children page directory's", async () => {
    const html = await resolveHead({
      ...dashboard,
      layoutModules: [{ metadata: {} }, { metadata: {} }],
      metadataRoutes: [
        metadataFile("icon", ["dashboard"], "/dashboard/icon.png"),
        metadataFile("icon", ["dashboard", "@alpha"], "/dashboard/alpha-icon.png"),
      ],
      slots: ["alpha"],
    });

    expect(html).toContain('<link rel="icon" href="/dashboard/alpha-icon.png"');
    expect(html).not.toContain('href="/dashboard/icon.png"');
  });

  // collectMetadata awaits every loader-tree item's resolveStaticMetadata
  // before mergeStaticMetadata replaces leafSegmentStaticIcons, so an earlier
  // slot's icon generator still runs, and its error still surfaces.
  it.each(["icon", "apple-icon"] as const)(
    "still runs an earlier slot's replaced %s generateImageMetadata",
    async (type) => {
      const generateImageMetadata = vi.fn(() => {
        throw new Error(`alpha ${type} generateImageMetadata failed`);
      });

      await expect(
        resolveHead({
          ...dashboard,
          layoutModules: [{ metadata: {} }, { metadata: {} }],
          metadataRoutes: [
            generatedIcon(type, ["dashboard", "@alpha"], generateImageMetadata),
            metadataFile(type, ["dashboard", "@beta"], `/dashboard/beta-${type}.png`),
          ],
        }),
      ).rejects.toThrow(`alpha ${type} generateImageMetadata failed`);
      expect(generateImageMetadata).toHaveBeenCalledTimes(1);
    },
  );

  // An unmatched slot renders its default as Next.js's `__DEFAULT__` node,
  // which carries none of the slot directory's files, so its generators never
  // run, here with a layout's own icons keeping every icon file out.
  it.each(["icon", "apple-icon"] as const)(
    "never runs an unmatched slot's %s generateImageMetadata",
    async (type) => {
      const generateImageMetadata = vi.fn(() => {
        throw new Error(`alpha ${type} generateImageMetadata failed`);
      });

      const html = await resolveHead({
        ...dashboard,
        layoutModules: [{ metadata: {} }, { metadata: { icons: "/explicit.png" } }],
        metadataRoutes: [generatedIcon(type, ["dashboard", "@alpha"], generateImageMetadata)],
        slots: ["alpha"],
        unmatchedSlots: ["alpha"],
      });

      expect(html).toContain('<link rel="icon" href="/explicit.png">');
      expect(generateImageMetadata).not.toHaveBeenCalled();
    },
  );

  // The same without explicit icons: the slot's files are neither run nor kept.
  it.each(["icon", "apple-icon"] as const)(
    "never runs or keeps an unmatched slot's %s files without explicit icons",
    async (type) => {
      const generateImageMetadata = vi.fn(() => [{ id: "alpha" }]);

      const html = await resolveHead({
        ...dashboard,
        layoutModules: [{ metadata: {} }, { metadata: {} }],
        metadataRoutes: [
          generatedIcon(type, ["dashboard", "@alpha"], generateImageMetadata),
          metadataFile(type, ["dashboard", "@alpha"], `/dashboard/alpha-${type}.png`),
        ],
        slots: ["alpha"],
        unmatchedSlots: ["alpha"],
      });

      expect(html).not.toContain("alpha");
      expect(generateImageMetadata).not.toHaveBeenCalled();
    },
  );

  it("runs replaced and kept icon generators once each, in loader-tree order", async () => {
    const calls: string[] = [];
    const icon = (slot: string) =>
      generatedIcon("icon", ["dashboard", `@${slot}`], () => {
        calls.push(slot);
        return [{ id: slot, size: { width: 16, height: 16 } }];
      });

    const html = await resolveHead({
      ...dashboard,
      layoutModules: [{ metadata: {} }, { metadata: {} }],
      metadataRoutes: [icon("beta"), icon("alpha")],
    });

    expect(calls).toEqual(["alpha", "beta"]);
    expect(html).toContain('<link rel="icon" href="/dashboard/icon/beta"');
    expect(html).not.toContain("/dashboard/icon/alpha");
  });

  // `@children` is the layout's `children` branch, not a named slot, so its
  // files resolve before the slots' even when a slot's replace them.
  it.each(["icon", "apple-icon"] as const)(
    "still runs a replaced @children %s generateImageMetadata first",
    async (type) => {
      const calls: string[] = [];
      const generated = (folder: string) =>
        generatedIcon(type, ["dashboard", `@${folder}`], () => {
          calls.push(folder);
          return [{ id: folder, size: { width: 16, height: 16 } }];
        });

      const html = await resolveHead({
        ...dashboard,
        layoutModules: [{ metadata: {} }, { metadata: {} }],
        metadataRoutes: [generated("beta"), generated("children")],
        slots: ["beta"],
      });

      expect(calls).toEqual(["children", "beta"]);
      expect(html).toContain(`href="/dashboard/${type}/beta"`);
      expect(html).not.toContain(`/dashboard/${type}/children`);
    },
  );

  // A not-found head has no page items: each active slot's branch is closed by
  // the fallback leaf, which still resolves that slot's files.
  it("runs every active slot's icon generator in a not-found head", async () => {
    const calls: string[] = [];
    const icon = (slot: string) =>
      generatedIcon("icon", ["dashboard", `@${slot}`], () => {
        calls.push(slot);
        return [{ id: slot, size: { width: 16, height: 16 } }];
      });
    const params = {};
    const routeSegments = ["dashboard"];
    const layoutTreePositions = [0, 1];
    const parallelBranches = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params,
      routeSegments,
      slots: Object.fromEntries(
        ["alpha", "beta"].map((name) => [
          name,
          { layoutIndex: 1, page: { metadata: {} }, routeSegments: [] },
        ]),
      ),
    });

    const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: { metadata: { title: "Not found" } },
      boundaryParams: params,
      boundaryRouteSegments: [],
      errorConvention: "not-found",
      layoutModules: [{ metadata: {} }, { metadata: {} }],
      layoutTreePositions,
      metadataRoutes: [icon("beta"), icon("alpha")],
      parallelBranches,
      params,
      pathname: "/dashboard",
      routePath: "/dashboard",
      routeSegments,
    });
    const html = renderMetadataToHtml(metadata as never);

    expect(calls).toEqual(["alpha", "beta"]);
    expect(html).toContain('<link rel="icon" href="/dashboard/icon/beta"');
    expect(html).not.toContain("/dashboard/icon/alpha");
  });

  it("renders no icon file when a layout sets icons", async () => {
    const html = await resolveHead({
      ...dashboard,
      layoutModules: [{ metadata: {} }, { metadata: { icons: "/explicit.png" } }],
      metadataRoutes: [
        metadataFile("icon", ["dashboard", "@alpha"], "/dashboard/alpha-icon.png"),
        metadataFile("icon", ["dashboard", "@beta"], "/dashboard/beta-icon.png"),
      ],
    });

    expect(html).toContain('<link rel="icon" href="/explicit.png">');
    expect(html).not.toContain("alpha-icon.png");
    expect(html).not.toContain("beta-icon.png");
  });
});

// Next.js 16.2.7 (both bundlers) collects favicon.ico and manifest.json only
// for the root layout and page (build/webpack/loaders/metadata/discover.ts,
// createStaticMetadataFromRoute with isRootLayoutOrRootPage). With them only in
// app/@alpha, app/@beta and app/(g), it renders no favicon or manifest link;
// in app/ itself, it renders both.
describe("favicon and manifest files outside the app directory itself", () => {
  const root = { routeSegments: [], layoutTreePositions: [0], layoutModules: [{ metadata: {} }] };

  it("renders neither slot's manifest or favicon", async () => {
    const html = await resolveHead({
      ...root,
      metadataRoutes: [
        metadataFile("manifest", ["@alpha"], "/alpha-manifest.json"),
        metadataFile("manifest", ["@beta"], "/beta-manifest.json"),
        metadataFile("favicon", ["@alpha"], "/alpha-favicon.ico"),
        metadataFile("favicon", ["@beta"], "/beta-favicon.ico"),
      ],
    });

    expect(html).not.toContain('rel="manifest"');
    expect(html).not.toContain("favicon.ico");
  });

  it("renders no route group's manifest or favicon", async () => {
    const html = await resolveHead({
      routeSegments: ["(g)", "grp"],
      layoutTreePositions: [0],
      layoutModules: [{ metadata: {} }],
      metadataRoutes: [
        metadataFile("manifest", ["(g)"], "/manifest.json"),
        metadataFile("favicon", ["(g)"], "/favicon.ico"),
      ],
      slots: [],
    });

    expect(html).not.toContain('rel="manifest"');
    expect(html).not.toContain("favicon.ico");
  });

  it("renders the app directory's manifest and favicon alongside the slots'", async () => {
    const html = await resolveHead({
      ...root,
      metadataRoutes: [
        metadataFile("manifest", [], "/manifest.json"),
        metadataFile("favicon", [], "/favicon.ico"),
        metadataFile("manifest", ["@alpha"], "/alpha-manifest.json"),
        metadataFile("favicon", ["@alpha"], "/alpha-favicon.ico"),
      ],
    });

    expect(html).toContain('<link rel="manifest" href="/manifest.json">');
    expect(html).toContain('<link rel="icon" href="/favicon.ico"');
    expect(html).not.toContain("alpha-manifest.json");
    expect(html).not.toContain("alpha-favicon.ico");
  });
});

// Next.js 16.2.7 (`next build --webpack` and Turbopack), for app/dashboard
// with an @alpha slot that has only default.js, renders no link for
// @alpha/icon.png and never calls @alpha/opengraph-image's
// generateImageMetadata: the unmatched slot is a `__DEFAULT__` loader-tree
// node holding the default page alone, so collectMetadata never resolves the
// slot directory's files. With @alpha/page.js it renders both.
describe("an unmatched slot's image files", () => {
  const dashboard = {
    routeSegments: ["dashboard"],
    layoutTreePositions: [0, 1],
    slots: ["alpha"],
    unmatchedSlots: ["alpha"],
  };

  it.each(["icon", "apple-icon"] as const)("renders no %s file of the slot", async (type) => {
    const html = await resolveHead({
      ...dashboard,
      layoutModules: [{ metadata: {} }, { metadata: {} }],
      metadataRoutes: [metadataFile(type, ["dashboard", "@alpha"], `/dashboard/alpha-${type}.png`)],
    });

    expect(html).not.toContain(`alpha-${type}.png`);
  });

  it.each([
    [
      "opengraph-image",
      "openGraph",
      '<meta property="og:image" content="https://example.com/og.png">',
    ],
    [
      "twitter-image",
      "twitter",
      '<meta name="twitter:image" content="https://example.com/og.png">',
    ],
  ] as const)("never runs the slot's %s generateImageMetadata", async (type, key, expected) => {
    const generateImageMetadata = vi.fn(() => {
      throw new Error(`alpha ${type} generateImageMetadata failed`);
    });

    const html = await resolveHead({
      ...dashboard,
      layoutModules: [
        { metadata: {} },
        { metadata: { [key]: { images: "https://example.com/og.png" } } },
      ],
      metadataRoutes: [
        {
          type,
          isDynamic: true,
          filePath: `/app/dashboard/@alpha/${type}.tsx`,
          routePrefix: "/dashboard",
          routeSegments: ["dashboard", "@alpha"],
          servedUrl: `/dashboard/${type}`,
          contentType: "image/png",
          module: { default: () => null, generateImageMetadata },
        },
      ],
    });

    expect(generateImageMetadata).not.toHaveBeenCalled();
    expect(html).toContain(expected);
  });

  it("renders no icon file of the slot in a not-found head", async () => {
    const params = {};
    const routeSegments = ["dashboard"];
    const layoutTreePositions = [0, 1];
    const parallelBranches = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params,
      routeSegments,
      slots: { alpha: { layoutIndex: 1, page: null, routeSegments: null } },
    });

    const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: { metadata: { title: "Not found" } },
      boundaryParams: params,
      boundaryRouteSegments: [],
      errorConvention: "not-found",
      layoutModules: [{ metadata: {} }, { metadata: {} }],
      layoutTreePositions,
      metadataRoutes: [metadataFile("icon", ["dashboard", "@alpha"], "/dashboard/alpha-icon.png")],
      parallelBranches,
      params,
      pathname: "/dashboard",
      routePath: "/dashboard",
      routeSegments,
    });

    expect(renderMetadataToHtml(metadata as never)).not.toContain("alpha-icon.png");
  });

  it("renders the slot's icon once the slot matches", async () => {
    const html = await resolveHead({
      ...dashboard,
      unmatchedSlots: [],
      layoutModules: [{ metadata: {} }, { metadata: {} }],
      metadataRoutes: [metadataFile("icon", ["dashboard", "@alpha"], "/dashboard/alpha-icon.png")],
    });

    expect(html).toContain('<link rel="icon" href="/dashboard/alpha-icon.png"');
  });
});
