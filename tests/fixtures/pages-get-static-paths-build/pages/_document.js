// A custom _document that sets the prerender's internal render-error marker
// on a valid page's response; the page still prerenders.
import Document, { Head, Html, Main, NextScript } from "next/document";

export default class MyDocument extends Document {
  static async getInitialProps(ctx) {
    if (ctx.pathname === "/document-marked") {
      ctx.res?.setHeader("x-vinext-prerender-render-error", "pages-data-methods");
    }
    return Document.getInitialProps(ctx);
  }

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
