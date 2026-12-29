// getStaticProps notFound answers with Next.js's 404 render, which a
// subresource request gets as the plain-text 404.
export default function GspNotFound() {
  return <p>This should never render</p>;
}

export function getStaticProps() {
  return { notFound: true, revalidate: 60 };
}
