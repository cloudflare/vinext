import type { GetServerSidePropsContext } from "next";

// A matched page that renders with a 404 status: it reaches pages-handler.ts,
// so it gets the development `no-store` even for a subresource request.
export function getServerSideProps({ res }: GetServerSidePropsContext) {
  res.statusCode = 404;
  return { props: {} };
}

export default function Status404() {
  return <p>status 404</p>;
}
