export function generateStaticParams() {
  return [{ id: "1" }];
}

export default function Page() {
  return <p>revalidate zero</p>;
}
