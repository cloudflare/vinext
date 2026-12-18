import Document, { Html, Head, Main, NextScript } from "next/document";

// A custom document without a `getInitialProps` of its own.
export default class MyDocument extends Document {
  render() {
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
}
