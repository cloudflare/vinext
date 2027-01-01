import Link from "next/link";

function ErrorPage({ statusCode }: { statusCode?: number }) {
  return (
    <>
      <p id="error-page">error page {statusCode}</p>
      <Link href="/plain" id="to-plain">
        to plain
      </Link>
    </>
  );
}

ErrorPage.getInitialProps = ({ res, err }: any) => {
  const statusCode = res ? res.statusCode : err ? err.statusCode : 404;
  return { statusCode };
};

export default ErrorPage;
