// A getStaticProps notFound result with a lifetime of its own.
export function getStaticProps() {
  return { notFound: true, revalidate: 30 };
}

export default function GspNotFound() {
  return null;
}
