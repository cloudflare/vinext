// A component that happens to be named `default`. It isn't a route segment,
// so this export isn't segment config and the build must not reject it.
export const revalidate = "1";

export default function Greeting() {
  return <p>hello</p>;
}
