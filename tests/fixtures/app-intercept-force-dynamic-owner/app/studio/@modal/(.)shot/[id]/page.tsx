// The intercept lists its params, so only its own @info slot makes it
// render dynamically.
export function generateStaticParams() {
  return [{ id: "1" }];
}

export default function InterceptedShot() {
  return <p>intercepted shot</p>;
}
