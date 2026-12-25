// No default export, but `dynamic = "force-dynamic"`: while prerendering,
// Next.js bails out of this segment before it checks its component, so the
// build doesn't fail. Dev still throws for it.
export const dynamic = "force-dynamic";
