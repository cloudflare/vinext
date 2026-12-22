function ErrorPage({ statusCode }: { statusCode?: number }) {
  return <p id="error-page">error page {statusCode}</p>;
}

ErrorPage.getInitialProps = ({ res, err, asPath }: any) => {
  // On /error-loop, throws whenever it is given a render error, so the 404
  // page rendered for one fails and the server has to end the error render.
  if (err && asPath?.startsWith("/error-loop")) throw new Error("error page failed");
  const statusCode = res ? res.statusCode : err ? err.statusCode : 404;
  return { statusCode };
};

export default ErrorPage;
