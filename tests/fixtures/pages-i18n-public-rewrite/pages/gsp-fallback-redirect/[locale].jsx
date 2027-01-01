// Used by E2E: pages-router/i18n-fallback-redirect.spec.ts
// Ported from Next.js: test/e2e/i18n-data-fetching-redirect/app/pages/gsp-fallback-redirect/[locale].js
export async function getStaticProps(ctx) {
  let toLocale = ctx.params.locale;
  if (toLocale === "from-ctx") {
    toLocale = ctx.locale;
  }

  return {
    redirect: {
      destination: `/${toLocale}/home`,
      permanent: false,
    },
  };
}

export async function getStaticPaths() {
  return { paths: [], fallback: true };
}

export default function Component() {
  return "gsp-fallback-redirect";
}
