import type { NextPageContext } from "next";

export default function ErrorPage({ statusCode }: { statusCode: number }) {
  return <p>{statusCode}</p>;
}

ErrorPage.getInitialProps = ({ res, err }: NextPageContext) => ({
  statusCode: res ? res.statusCode : err ? (err.statusCode ?? 500) : 404,
});
