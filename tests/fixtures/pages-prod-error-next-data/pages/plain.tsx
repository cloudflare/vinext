// A page without data fetching, so a client navigation to it runs
// _app.getInitialProps in the browser.
export default function Plain() {
  return <p id="plain-page">plain page</p>;
}
