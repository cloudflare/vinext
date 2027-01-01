// Used by E2E: pages-router/i18n-fallback-redirect.spec.ts
// Ported from Next.js: test/e2e/i18n-data-fetching-redirect/app/pages/home.js
import { useRouter } from "next/router";

export default function Component() {
  const router = useRouter();
  return (
    <>
      <p id="router-locale">{router.locale}</p>
      <p id="router-pathname">{router.pathname}</p>
      <p id="router-as-path">{router.asPath}</p>
    </>
  );
}
