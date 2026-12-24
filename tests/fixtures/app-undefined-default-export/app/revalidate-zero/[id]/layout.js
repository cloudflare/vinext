// No default export, but `revalidate = 0`: while prerendering, Next.js bails
// out of this segment before it checks its component, so the build doesn't
// fail.
export const revalidate = 0;
