import type { GetServerSidePropsContext } from "next";

// Sets the page handler's internal marker header itself, which must not keep
// the next.config policy over the development `no-store`.
export function getServerSideProps({ res }: GetServerSidePropsContext) {
  res.setHeader("x-vinext-pages-own-cache-control", "1");
  return { props: {} };
}

export default function SpoofedMarker() {
  return <p>spoofed marker</p>;
}
