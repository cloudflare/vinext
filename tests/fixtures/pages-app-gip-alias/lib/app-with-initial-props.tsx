import App, { type AppContext, type AppProps } from "next/app";

export default function MyApp({ Component, pageProps }: AppProps) {
  return <Component {...pageProps} />;
}

// An _app getInitialProps of its own opts every page without getStaticProps
// out of Automatic Static Optimization.
MyApp.getInitialProps = async (context: AppContext) => App.getInitialProps(context);
