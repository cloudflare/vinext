// Rewrites whose destinations are files in public/: an afterFiles rewrite that
// hides a static page's .html suffix, and a fallback rewrite to a text file.
export default {
  async headers() {
    return [{ source: "/auth/:path*", headers: [{ key: "x-auth-page", value: "1" }] }];
  },
  async rewrites() {
    return {
      afterFiles: [{ source: "/auth/no-access", destination: "/auth/no-access.html" }],
      fallback: [{ source: "/auth/notes", destination: "/auth/notes.txt" }],
    };
  },
};
