// A custom /500 page whose own render throws. Its 500 status is not a
// rendered page here: `next build` fails while prerendering it.
export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function Custom500() {
  return <p>custom 500</p>;
}
