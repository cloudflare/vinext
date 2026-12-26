// A server component logging an Error. In dev, React replays the log in the
// browser, where Next.js shows it as a Console Error labelled "Server".
export default function Page() {
  console.error(new Error("rsc console boom"));
  return <p data-testid="rsc-console-error-content">rsc console error</p>;
}
