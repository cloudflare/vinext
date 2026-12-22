// An `_error` with getStaticProps is still static for `next build`
// (`hasNonStaticErrorPage` counts only a custom getInitialProps or
// getServerSideProps), so it prerenders 404.html and 500.html from it. Under
// i18n the pages manifest lists that 500 per locale, and the server answers a
// render error with it, so its __NEXT_DATA__ has no `err`.
function ErrorPage({ label }: { label?: string }) {
  return <p id="error-page">{label}</p>;
}

export function getStaticProps() {
  return { props: { label: "from getStaticProps" } };
}

export default ErrorPage;
