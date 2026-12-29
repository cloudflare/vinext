/** @type {import('vinext').NextConfig} */
export default {
  async rewrites() {
    return {
      // A static page whose path a rewrite moves to a page that throws.
      // Next.js's export worker renders the source page itself, without
      // request rewrites, so the destination's error fails no build.
      beforeFiles: [{ source: "/rewrite-source", destination: "/rewrite-target/a" }],
    };
  },
};
