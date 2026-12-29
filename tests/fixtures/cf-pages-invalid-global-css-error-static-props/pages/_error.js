// A custom error page with getStaticProps. Next.js answers its rendered page
// with the HTML document on a data request too (pages-handler.ts), even once
// an earlier render has stored its entry.
export async function getStaticProps() {
  return { props: { fromStaticProps: true } };
}

export default function ErrorPage() {
  return <div>Custom error page.</div>;
}
