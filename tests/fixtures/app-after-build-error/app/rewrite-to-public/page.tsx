// The test's next.config rewrites this path, before the filesystem, to
// public/after-build-public.txt, so the build gets that file, not this page.
export default function Page() {
  return <div>Page a rewrite to a public file hides</div>;
}
