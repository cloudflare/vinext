// Ported from Next.js: test/e2e/app-document-import-order/pages/_app.js
import type { AppProps } from "next/app";
import sideEffect from "../side-effect-module";

sideEffect("_app");

export default function MyApp({ Component, pageProps }: AppProps) {
  return <Component {...pageProps} />;
}
