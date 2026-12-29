import type { GetServerSidePropsContext } from "next";

// getServerSideProps ends the response itself, so the page never renders.
export function getServerSideProps({ res }: GetServerSidePropsContext) {
  res.end("ended in getServerSideProps");
  return { props: {} };
}

export default function EndsResponse() {
  return null;
}
