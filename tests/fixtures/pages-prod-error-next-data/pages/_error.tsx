function ErrorPage({ statusCode }: { statusCode?: number }) {
  return <p id="error-page">error page {statusCode}</p>;
}

ErrorPage.getInitialProps = ({ res, err }: any) => {
  const statusCode = res ? res.statusCode : err ? err.statusCode : 404;
  return { statusCode };
};

export default ErrorPage;
