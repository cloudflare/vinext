import { renderToString } from "react-dom/server";

export default function MyApp({ Component, pageProps }) {
  return <Component {...pageProps} />;
}

// Renders the tree once before the page renders, as data-prefetching
// libraries do. In Next.js the `AppTree` renders inside the request's
// styled-jsx registry, so the rules of this pass reach the head too.
MyApp.getInitialProps = async ({ AppTree }) => {
  renderToString(<AppTree pageProps={{ prepass: true }} />);
  return { pageProps: {} };
};
