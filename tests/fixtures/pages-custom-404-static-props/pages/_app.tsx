import type { AppContext, AppProps } from "next/app";

// With `?end-in-hook`, getInitialProps ends the response while the 404 page
// renders. It runs before the requested page's own data method too, so it
// leaves that render alone.
export default function App({ Component, pageProps }: AppProps) {
  return <Component {...pageProps} />;
}

App.getInitialProps = async ({ ctx }: AppContext) => {
  if (ctx.pathname === "/404" && ctx.req?.url?.includes("end-in-hook") && ctx.res) {
    ctx.res.end("ended in getInitialProps");
  }
  return { pageProps: {} };
};
