import type { AppContext, AppProps } from "next/app";
import App from "next/app";

export default function MyApp({ Component, pageProps }: AppProps): React.ReactNode {
  return <Component {...pageProps} />;
}

// Sends a redirect for `/sent-then-throws` before that page's getStaticProps
// throws.
MyApp.getInitialProps = async (context: AppContext) => {
  const { res, pathname } = context.ctx;
  if (pathname === "/sent-then-throws" && res) {
    res.writeHead(307, { Location: "/" });
    res.end();
  }
  return App.getInitialProps(context);
};
