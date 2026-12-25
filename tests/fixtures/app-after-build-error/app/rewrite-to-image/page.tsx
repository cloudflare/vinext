// The test's next.config rewrites this path, before the filesystem, to the
// image endpoint for public/after-build-image.png, so the build gets that
// image, not this page.
export default function Page() {
  return <div>Page a rewrite to the image endpoint hides</div>;
}
