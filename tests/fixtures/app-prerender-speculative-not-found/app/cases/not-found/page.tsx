import { notFound } from "next/navigation";

// No segment config and no dynamic API: Next.js's build prerenders this page
// and stores its not-found boundary as the path's static 404.
// Ported from Next.js: test/e2e/app-dir/cache-components/app/cases/not-found/page.tsx
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/cache-components/app/cases/not-found/page.tsx
export default async function Page() {
  notFound();
}
