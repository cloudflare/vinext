// A static `_error`: no getInitialProps, so `next build` prerenders it as
// 404.html and 500.html. Without i18n the pages manifest has no /500, so the
// server renders `_error` for a render error, and its __NEXT_DATA__ has `err`.
function ErrorPage({ statusCode }: { statusCode?: number }) {
  return <p id="error-page">error page {statusCode}</p>;
}

export default ErrorPage;
