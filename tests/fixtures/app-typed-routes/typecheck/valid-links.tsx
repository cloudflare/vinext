// Ported from Next.js: test/e2e/app-dir/typed-routes/typed-links.test.ts
// ("should pass type checking with valid routes", "should work with Route type
// casting", "should pass type checking with valid redirect routes" and "should
// work with redirect Route type casting").
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/typed-routes/typed-links.test.ts
import type { Route } from "next";
import Form from "next/form";
import Link from "next/link";
import { permanentRedirect, redirect, useRouter } from "next/navigation";

export function ValidLinks() {
  return (
    <div>
      <Link href="/">Simple Route</Link>
      <Link href="/dashboard">Simple Route</Link>
      <Link href="/project/123">Dynamic Route</Link>
      <Link href="/gallery/photo/some-slug">Dynamic Route</Link>
      <Link href="/_shop/">Optional Catchall Route</Link>
      <Link href="/docs/some/thing">Catchall Route</Link>
      <Link href="/api-legacy/v1/testing">Rewrite Route</Link>
      <Link href="/blog/category/testing">Redirect Route</Link>
      <Link href="/about">Pages Router Route</Link>
      <Link href="/users/1">Pages Router Dynamic Route</Link>
      <Link href="/api-test">Route Handler</Link>
      <Link href="/dashboard?tab=team">Search Params</Link>
      <Link href="/project/123#top">Hash</Link>
      <Link href="https://example.com">External</Link>
      <Link href={{ pathname: "/anything" }}>Url Object</Link>
    </div>
  );
}

export function RouteCasting() {
  const dynamicPath = "/dynamic-path";

  return <Link href={dynamicPath as Route}>Casted Route</Link>;
}

export function ValidRedirects() {
  function handleRedirect() {
    redirect("/dashboard");
    permanentRedirect("/project/123");
  }

  return <button onClick={handleRedirect}>Test Redirects</button>;
}

export function RedirectCasting() {
  function handleRedirect() {
    const dynamicPath = "/dynamic-path";
    redirect(dynamicPath as Route);
    permanentRedirect(dynamicPath as Route);
  }

  return <button onClick={handleRedirect}>Casted Redirects</button>;
}

export function ValidRouter() {
  const router = useRouter();
  router.push("/docs/a/b");
  router.replace("/dashboard/settings");
  router.prefetch("/users/1");
  // The rest of the router stays as next/navigation declares it.
  router.back();
  router.forward();
  router.refresh();
  // vinext's own extension of the router.
  const _bfcacheId: string = router.bfcacheId;

  return <Form action="/dashboard">Search</Form>;
}
