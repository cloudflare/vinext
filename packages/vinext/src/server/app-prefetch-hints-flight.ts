import {
  createServerDecodeClientManifest,
  createServerManifest,
} from "@vitejs/plugin-rsc/core/rsc";
import { createFromReadableStream } from "@vitejs/plugin-rsc/react/rsc";

type ServerConsumerManifest = {
  moduleLoading: null;
  moduleMap: ReturnType<typeof createServerDecodeClientManifest>;
  serverModuleMap: ReturnType<typeof createServerManifest>;
};

/**
 * Decodes a page's own prerendered Flight payload in the RSC environment, for
 * the prefetch-hints collector to measure each segment.
 *
 * Like Next.js (packages/next/src/server/app-render/app-render.tsx:11153-11161,
 * read in collect-segment-data.tsx:189-197), `moduleLoading` is null: the
 * decoder must not preinitialize the chunks a client reference's row names, it
 * only re-encodes the reference. @vitejs/plugin-rsc's default consumer manifest
 * leaves `moduleLoading` undefined, and React's Flight client only skips the
 * preinit on `null`, so a row carrying chunks (which vinext names, see
 * app-client-reference-manifest.ts) threw reading `undefined.prefix`.
 */
export function decodePrerenderedFlight<T = unknown>(
  rscData: ArrayBuffer | Uint8Array | string,
  options: {
    /**
     * Keep the decoded stream open, as Next.js's collectSegmentData decodes
     * with `createUnclosingPrefetchStream` (collect-segment-data.tsx:189-192,
     * 1446-1475): a partial shell's holes are rows that never arrive, and a
     * closed stream would reject them ("Connection closed") instead of
     * leaving them pending.
     */
    keepOpen?: boolean;
  } = {},
): Promise<T> {
  const serverConsumerManifest: ServerConsumerManifest = {
    moduleLoading: null,
    moduleMap: createServerDecodeClientManifest(),
    serverModuleMap: createServerManifest(),
  };
  const flightOptions: Parameters<typeof createFromReadableStream>[1] & {
    serverConsumerManifest: ServerConsumerManifest;
  } = { serverConsumerManifest };
  const stream = options.keepOpen
    ? new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(new Uint8Array(await new Blob([rscData as BlobPart]).arrayBuffer()));
        },
      })
    : (new Blob([rscData as BlobPart]).stream() as ReadableStream<Uint8Array>);
  return createFromReadableStream<T>(stream, flightOptions);
}
