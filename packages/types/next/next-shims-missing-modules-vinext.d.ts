declare module "next/config" {
  type RuntimeConfig = {
    serverRuntimeConfig: Record<string, unknown>;
    publicRuntimeConfig: Record<string, unknown>;
  };
  export default function getConfig(): RuntimeConfig;
}

declare module "next/amp" {
  export function useAmp(): boolean;
  export function isInAmpMode(): boolean;
}

declare module "next/offline" {
  export function useOffline(): boolean;
}

// Added in Next.js canary after 16.2.7, the version the vendored types track.
// Mirrors packages/next/src/server/image-optimizer/transform.ts.
declare module "next/experimental/image-optimizer-transform" {
  export class ImageError extends Error {
    statusCode: number;
    constructor(statusCode: number, message: string);
  }
  export function getMaxAge(cacheControl: string | null | undefined): number;
  export function getSharp(): Promise<unknown>;
  export type ImageUpstream = {
    buffer: Buffer;
    contentType: string | null | undefined;
    cacheControl: string | null | undefined;
    etag: string;
  };
  export type ImageOptimizerTransformParams = {
    href: string;
    width: number;
    quality: number;
    mimeType: string;
  };
  export type ImageOptimizerTransformLogger = {
    error(...args: unknown[]): void;
    warnOnce(message: string): void;
  };
  export type ImageOptimizerTransformOptions = {
    dangerouslyAllowSVG?: boolean;
    minimumCacheTTL?: number;
    concurrency?: number | null;
    operationCache?: boolean | null;
    maxInputPixels?: number;
    sequentialRead?: boolean | null;
    timeoutInSeconds?: number;
    mozjpeg?: boolean;
    logger?: ImageOptimizerTransformLogger;
  };
  export type ImageOptimizerResult = {
    buffer: Buffer;
    contentType: string;
    maxAge: number;
    etag: string;
    upstreamEtag: string;
    optimized: boolean;
    error?: unknown;
  };
  export function imageOptimizerTransform(
    imageUpstream: ImageUpstream,
    paramsResult: ImageOptimizerTransformParams,
    opts?: ImageOptimizerTransformOptions,
  ): Promise<ImageOptimizerResult>;
}

// The asset and worker import queries vinext builds with Vite, typed as
// vite/client.d.ts declares them. Next.js types the asset imports its bundler
// handles through next/image-types/global; these are the ones vinext's bundler
// adds. Only the query forms are declared: vite/client's file-extension
// modules (`*.svg`, `*.png`, ...) would conflict with next/image-types/global,
// which keeps typing those like Next.js. This file is part of both
// `vinext/types` and `vinext/types/augmentations`, so the build type check
// accepts them whichever next-env.d.ts the project has.

declare module "*?worker" {
  const workerConstructor: {
    new (options?: { name?: string }): Worker;
  };
  export default workerConstructor;
}

declare module "*?worker&inline" {
  const workerConstructor: {
    new (options?: { name?: string }): Worker;
  };
  export default workerConstructor;
}

declare module "*?worker&url" {
  const src: string;
  export default src;
}

declare module "*?sharedworker" {
  const sharedWorkerConstructor: {
    new (options?: { name?: string }): SharedWorker;
  };
  export default sharedWorkerConstructor;
}

declare module "*?sharedworker&inline" {
  const sharedWorkerConstructor: {
    new (options?: { name?: string }): SharedWorker;
  };
  export default sharedWorkerConstructor;
}

declare module "*?sharedworker&url" {
  const src: string;
  export default src;
}

declare module "*?raw" {
  const src: string;
  export default src;
}

declare module "*?url" {
  const src: string;
  export default src;
}

declare module "*?inline" {
  const src: string;
  export default src;
}

declare module "*?no-inline" {
  const src: string;
  export default src;
}

declare module "*?url&inline" {
  const src: string;
  export default src;
}

declare module "*?url&no-inline" {
  const src: string;
  export default src;
}
