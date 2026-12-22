function ErrorPage({ statusCode }: { statusCode?: number }) {
  return <p id="error-page">error page {statusCode}</p>;
}

ErrorPage.getInitialProps = ({ res, err }: any) => {
  // Throws only when it is given this render error, so the 404 page rendered
  // for it fails and the server has to end the error render.
  if (err?.message === "error page loop") throw new Error("error page failed");
  const statusCode = res ? res.statusCode : err ? err.statusCode : 404;
  return { statusCode };
};

export default ErrorPage;
