// The getStaticProps /500 page answers notFound, so the server renders the
// 404 page (here the dynamic `_error`) for a render error instead. Next.js
// keeps that error on the request (base-server.ts `invokeError`), so the
// 404 page's __NEXT_DATA__ has it.
export default function Custom500() {
  return <p>custom 500</p>;
}

export function getStaticProps() {
  return { notFound: true };
}
