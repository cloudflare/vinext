import { after } from "next/server";
import { notFound } from "next/navigation";

// notFound() thrown in after() is a dynamic usage error too: Next.js'
// exportAppPage leaves the page dynamic (export/routes/app-page.ts).
export default function Index() {
  after(() => {
    notFound();
  });
  return <div>Page whose after() calls notFound()</div>;
}
