// A static `_error`: no getInitialProps, so `next build` prerenders it as
// 404.html and 500.html. Under i18n the pages manifest lists that 500 per
// locale, and the server answers a render error with it, so its
// __NEXT_DATA__ has no `err`.
function ErrorPage({ statusCode }: { statusCode?: number }) {
  return <p id="error-page">error page {statusCode}</p>;
}

export default ErrorPage;
