// Ported from Next.js: test/e2e/app-dir/typed-routes/typed-links.test.ts
// ("should fail type checking with invalid routes" and "should fail type
// checking with invalid redirect routes"). Every line below must fail tsc.
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/typed-routes/typed-links.test.ts
import Form from "next/form";
import Link from "next/link";
import { permanentRedirect, redirect, useRouter } from "next/navigation";

export function InvalidLinks() {
  return (
    <div>
      <Link href="/invalid-route">Invalid</Link>
    </div>
  );
}

export function InvalidRedirects() {
  function handleRedirect() {
    redirect("/invalid-route");
    permanentRedirect("/another-invalid-route");
  }

  return <button onClick={handleRedirect}>Invalid Redirects</button>;
}

export function InvalidRouter() {
  const router = useRouter();
  router.push("/invalid-push");

  return <Form action="/invalid-form">Search</Form>;
}
