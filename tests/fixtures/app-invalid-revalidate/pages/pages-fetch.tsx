// Next.js renders Pages Router pages without a work store, so its patched
// fetch passes this call through without validating `next.revalidate`.
export async function getServerSideProps() {
  const response = await fetch("data:text/plain,pages-value", {
    // @ts-expect-error -- deliberately invalid
    next: { revalidate: "1" },
  });
  return { props: { value: await response.text() } };
}

export default function PagesFetch({ value }: { value: string }) {
  return <p id="data">{value}</p>;
}
