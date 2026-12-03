import type { AppProps } from "next/app";

(
  globalThis as { __vinextRootDocumentErrorAppLoaded?: boolean }
).__vinextRootDocumentErrorAppLoaded = true;

export default function MyApp({ Component, pageProps }: AppProps) {
  return <Component {...pageProps} />;
}
