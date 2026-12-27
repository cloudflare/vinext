// Rewrites whose destinations are files in public/: an afterFiles rewrite that
// hides a static page's .html suffix, one to a file whose name needs escaping,
// one to a file too large to buffer, and a fallback rewrite to a text file.
export default {
  async headers() {
    return [
      { source: "/auth/:path*", headers: [{ key: "x-auth-page", value: "1" }] },
      // Sent with the whole file; a range response sends the file's own range.
      { source: "/auth/notes", headers: [{ key: "content-range", value: "bytes 0-1/2" }] },
    ];
  },
  async rewrites() {
    return {
      afterFiles: [
        { source: "/auth/no-access", destination: "/auth/no-access.html" },
        { source: "/auth/hash", destination: "/auth/C%23-notes.txt" },
        { source: "/auth/large", destination: "/auth/large.txt" },
      ],
      fallback: [{ source: "/auth/notes", destination: "/auth/notes.txt" }],
    };
  },
};
