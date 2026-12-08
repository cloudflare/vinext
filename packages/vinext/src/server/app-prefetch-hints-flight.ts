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
): Promise<T> {
  const serverConsumerManifest: ServerConsumerManifest = {
    moduleLoading: null,
    moduleMap: createServerDecodeClientManifest(),
    serverModuleMap: createServerManifest(),
  };
  const options: Parameters<typeof createFromReadableStream>[1] & {
    serverConsumerManifest: ServerConsumerManifest;
  } = { serverConsumerManifest };
  return createFromReadableStream<T>(
    new Blob([rscData as BlobPart]).stream() as ReadableStream<Uint8Array>,
    options,
  );
}
