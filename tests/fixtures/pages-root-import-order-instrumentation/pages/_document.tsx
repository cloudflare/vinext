// Ported from Next.js: test/e2e/app-document-import-order/pages/_document.js
import Document, { Html, Head, Main, NextScript } from "next/document";
import sideEffect from "../side-effect-module";

sideEffect("_document");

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
