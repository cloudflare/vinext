import Document, { Html, Head, Main, NextScript } from "next/document";

// Calls `ctx.renderPage()` itself instead of `ctx.defaultGetInitialProps()`,
// so it returns no `styles`.
export default class MyDocument extends Document {
  static async getInitialProps(ctx) {
    const page = await ctx.renderPage();
    return { ...page };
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
