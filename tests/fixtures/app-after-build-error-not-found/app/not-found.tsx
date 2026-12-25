import { after } from "next/server";

// The build exports the 404 page like any other page: its after() work must
// finish, and a failed task fails the build. The app has no pages, since every
// page's payload renders this component too.
export default function NotFound() {
  after(() => {
    throw new Error('My cool error thrown inside after on route "/_not-found"');
  });
  return <div>Not found with after()</div>;
}
