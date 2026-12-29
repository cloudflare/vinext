// A valid page shadowed by a next.config redirect. Its data methods are fine,
// so the build passes and the redirect stays a runtime answer.
export default function Page() {
  return <p>moved page</p>;
}
