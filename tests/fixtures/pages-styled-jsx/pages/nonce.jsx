// A Node.js page: on the edge runtime, Next.js never calls the document's
// `getInitialProps`, so the rules carry no nonce there (render.tsx).
export default function NoncePage() {
  return (
    <section>
      <style jsx>{`
        p {
          color: darkorange;
        }
      `}</style>
      <p>styled-jsx with a nonce</p>
    </section>
  );
}
