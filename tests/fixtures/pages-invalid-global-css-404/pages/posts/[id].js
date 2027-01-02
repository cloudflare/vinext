// Only /posts/1 is listed: another id is a `fallback: false` miss.
export function getStaticPaths() {
  return { paths: [{ params: { id: "1" } }], fallback: false };
}

export function getStaticProps({ params }) {
  return { props: { id: params.id } };
}

export default function Post({ id }) {
  return <div>Post {id}</div>;
}
