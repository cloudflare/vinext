import { Html, Head, Main, NextScript } from "next/document";

// A custom document without a `getInitialProps`: a function component.
export default function MyDocument() {
  return (
    <Html>
      <Head />
      <body>
        <Main />
        <NextScript />
      </body>
    </Html>
  );
}
