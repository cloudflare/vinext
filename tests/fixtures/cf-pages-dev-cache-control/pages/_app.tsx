import type { AppContext, AppProps } from "next/app";

// With `?end-in-hook`, getInitialProps ends the response while the 404 page
// renders, and leaves every other render alone.
export default function App({ Component, pageProps }: AppProps) {
  return <Component {...pageProps} />;
}

App.getInitialProps = async ({ ctx }: AppContext) => {
  // A policy on the source page's response, set before its getStaticProps
  // returns notFound.
  if (ctx.pathname === "/gsp-not-found-app-policy" && ctx.res) {
    ctx.res.setHeader("Cache-Control", "public, max-age=60");
  }
  if (ctx.pathname === "/404" && ctx.req?.url?.includes("end-in-hook") && ctx.res) {
    ctx.res.end("ended in getInitialProps");
  }
  return { pageProps: {} };
};
