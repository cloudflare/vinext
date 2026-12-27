import { describe, expect, it, vi } from "vite-plus/test";
import {
  resolveActiveParallelRouteHeadInputs,
  resolveAppPageHead,
} from "../packages/vinext/src/server/app-page-head.js";
import { applyFileBasedMetadata } from "../packages/vinext/src/server/file-based-metadata.js";
import type { MetadataFileRoute } from "../packages/vinext/src/server/metadata-routes.js";

function staticFile(
  type: "icon" | "opengraph-image",
  routeSegments: string[],
  servedUrl: string,
): MetadataFileRoute {
  const visible = routeSegments.filter((s) => !s.startsWith("@") && !s.startsWith("("));
  const kind = type === "icon" ? "icon" : "openGraph";
  return {
    type,
    isDynamic: false,
    filePath: `/app/${routeSegments.join("/")}${servedUrl}`,
    routePrefix: visible.length > 0 ? `/${visible.join("/")}` : "",
    routeSegments,
    servedUrl,
    contentType: "image/png",
    headData: { kind, href: servedUrl, type: "image/png" } as never,
  };
}

function generated(
  type: "icon" | "opengraph-image",
  routeSegments: string[],
  generateImageMetadata: () => unknown,
): MetadataFileRoute {
  const visible = routeSegments.filter((s) => !s.startsWith("@") && !s.startsWith("("));
  return {
    type,
    isDynamic: true,
    filePath: `/app/${routeSegments.join("/")}/${type}.tsx`,
    routePrefix: visible.length > 0 ? `/${visible.join("/")}` : "",
    routeSegments,
    servedUrl: `/${[...visible, type].join("/")}`,
    contentType: "image/png",
    module: { default: () => null, generateImageMetadata },
  };
}

async function resolveHead(options: {
  routeSegments: string[];
  layoutTreePositions: number[];
  layoutModules: Record<string, unknown>[];
  metadataRoutes: MetadataFileRoute[];
  slots?: string[];
}) {
  const { routeSegments, layoutTreePositions } = options;
  const params = {};
  const parallelRoutes = resolveActiveParallelRouteHeadInputs({
    layoutTreePositions,
    params,
    routeSegments,
    slots: Object.fromEntries(
      (options.slots ?? []).map((name) => [
        name,
        {
          layoutIndex: layoutTreePositions.length - 1,
          page: { metadata: {} },
          routeSegments: [],
        },
      ]),
    ),
  }).map((input) => input.head);
  const pathname = `/${routeSegments.join("/")}`;
  return resolveAppPageHead<Record<string, unknown>>({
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
}

// Next.js 16.2.7 collectMetadata (dist/lib/metadata/resolve-metadata.js)
// awaits resolveStaticMetadata(tree[2], props) for every loader-tree item, one
// after another, before mergeStaticMetadata replaces an earlier item's files.
describe("file-image generators of every loader-tree item, one item at a time", () => {
  it.each(["icon", "opengraph-image"] as const)(
    "still runs an ancestor directory's replaced %s generateImageMetadata",
    async (type) => {
      const rootGenerator = vi.fn(() => {
        throw new Error(`root ${type} generateImageMetadata failed`);
      });

      await expect(
        resolveHead({
          routeSegments: ["dashboard"],
          layoutTreePositions: [0, 1],
          layoutModules: [{ metadata: {} }, { metadata: {} }],
          metadataRoutes: [
            generated(type, [], rootGenerator),
            staticFile(type, ["dashboard"], `/dashboard/${type}.png`),
          ],
        }),
      ).rejects.toThrow(`root ${type} generateImageMetadata failed`);
      expect(rootGenerator).toHaveBeenCalledTimes(1);
    },
  );

  it("reports @alpha's delayed rejection and never starts @beta's generator", async () => {
    const alpha = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error("alpha generateImageMetadata failed");
    });
    const beta = vi.fn(() => {
      throw new Error("beta generateImageMetadata failed");
    });

    await expect(
      resolveHead({
        routeSegments: ["dashboard"],
        layoutTreePositions: [0, 1],
        layoutModules: [{ metadata: {} }, { metadata: {} }],
        metadataRoutes: [
          generated("icon", ["dashboard", "@alpha"], alpha),
          generated("icon", ["dashboard", "@beta"], beta),
        ],
        slots: ["alpha", "beta"],
      }),
    ).rejects.toThrow("alpha generateImageMetadata failed");
    expect(alpha).toHaveBeenCalledTimes(1);
    expect(beta).not.toHaveBeenCalled();
  });
});
