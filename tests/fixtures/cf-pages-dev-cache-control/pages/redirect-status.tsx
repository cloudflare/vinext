import type { GetServerSidePropsContext } from "next";

// A 3xx status without a redirect result: the page still renders, so it gets
// the development `no-store`.
export function getServerSideProps({ res }: GetServerSidePropsContext) {
  res.statusCode = 301;
  return { props: {} };
}

export default function RedirectStatus() {
  return <p>redirect status</p>;
}
