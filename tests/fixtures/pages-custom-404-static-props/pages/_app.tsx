import type { AppContext, AppProps } from "next/app";

// With `?end-in-hook`, getInitialProps ends the response.
export default function App({ Component, pageProps }: AppProps) {
  return <Component {...pageProps} />;
}

App.getInitialProps = async ({ ctx }: AppContext) => {
  if (ctx.req?.url?.includes("end-in-hook") && ctx.res) {
    ctx.res.end("ended in getInitialProps");
  }
  return { pageProps: {} };
};
