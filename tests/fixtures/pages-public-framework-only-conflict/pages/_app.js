// The pages directory holds only a custom App. Next still maps the framework
// pages, so public/_error conflicts with /_error.
export default function App({ Component, pageProps }) {
  return <Component {...pageProps} />;
}
