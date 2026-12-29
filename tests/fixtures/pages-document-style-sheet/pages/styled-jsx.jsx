// A styled-jsx page under a `_document.getInitialProps` that spreads
// `Document.getInitialProps(ctx)`: its styled-jsx rules reach the head through
// the `styles` Next.js's `defaultGetInitialProps` returns.
export default function StyledJsxPage() {
  return (
    <div>
      <style jsx>{`
        p {
          color: blue;
        }
      `}</style>
      <p>styled-jsx under getInitialProps</p>
    </div>
  );
}
