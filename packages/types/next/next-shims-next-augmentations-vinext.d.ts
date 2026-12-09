import "next/dist/shared/lib/app-router-context.shared-runtime";

declare module "next/dist/shared/lib/app-router-context.shared-runtime" {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- module augmentation requires interface merging
  interface AppRouterInstance {
    // Next.js 16.4 declares `bfcacheId: string` itself; a merged property
    // must repeat its modifiers exactly (TS2687), so this one is not readonly.
    bfcacheId: string;
  }
}
