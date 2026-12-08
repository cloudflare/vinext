// Next.js builds `pages/404` as a static page: one with getInitialProps or
// getServerSideProps fails `next build` (build/index.ts:2852-2861), so this
// one reads nothing from the request.
export default function Custom404() {
  return (
    <div>
      <h1 data-testid="error-title">404 - Page Not Found</h1>
      <p data-testid="error-message">Sorry, the page you are looking for does not exist.</p>
    </div>
  );
}
