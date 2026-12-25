import { after } from "next/server";

// The build prerenders /_not-found, so it runs this after() work, and its
// error fails the build. Every page's payload renders this component too, but
// the root layout leaves each page dynamic.
export default function NotFound() {
  after(() => {
    throw new Error('My cool error thrown inside after on route "/_not-found"');
  });
  return <div>Not found with after()</div>;
}
