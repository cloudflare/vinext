import pixel from "./pixel.png";

// Redirects to the build asset a static image import emits under
// /_next/static/media, for an image source that is not static itself.
export function GET() {
  return new Response(null, { status: 307, headers: { Location: pixel.src } });
}
