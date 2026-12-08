type Props = { slug: string };

// A root dynamic page with blocking fallback accepts any top-level path, so a
// 404 page requested through routing would render here instead of `_error`.
export function getStaticPaths() {
  return {
    paths: [{ params: { slug: "hello" } }],
    fallback: "blocking",
  };
}

export function getStaticProps({ params }: { params: { slug: string } }) {
  return { props: { slug: params.slug } };
}

export default function SlugPage({ slug }: Props) {
  return <p id="slug-page">slug page: {slug}</p>;
}
