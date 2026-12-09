/**
 * Next.js compat: the dynamic copy of layout-viewport-error-with-boundary. Its
 * page is `force-dynamic`, as Next.js's own metadata-error fixtures are, so
 * production streams the recovered shell instead of failing a static render.
 * Source: https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/global-error/basic/app/metadata-error-with-boundary/page.js
 */
export function generateViewport() {
  throw new Error("Layout viewport error");
}

export default function Layout({ children }: { children: React.ReactNode }) {
  return <section>{children}</section>;
}
