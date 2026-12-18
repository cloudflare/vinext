import Document, { Html, Head, Main, NextScript } from "next/document";

// Calls `ctx.renderPage()` itself instead of `ctx.defaultGetInitialProps()`,
// so it returns no `styles`. On `/default-twice`, it renders the page twice
// through `ctx.defaultGetInitialProps()` and returns the second result.
export default class MyDocument extends Document {
  static async getInitialProps(ctx) {
    if (ctx.pathname === "/default-twice") {
      await ctx.defaultGetInitialProps(ctx);
      return ctx.defaultGetInitialProps(ctx);
    }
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
