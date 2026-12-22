import type { GetServerSidePropsContext } from "next";

// A notFound result whose getServerSideProps sets the page handler's internal
// marker header itself: the data response still keeps its own policy.
export function getServerSideProps({ res }: GetServerSidePropsContext) {
  res.setHeader("x-vinext-pages-own-cache-control", "1");
  return { notFound: true };
}

export default function NotFoundSpoofedMarker() {
  return null;
}
