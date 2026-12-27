export default {
  async headers() {
    return [
      {
        source: "/user-content/:path*",
        headers: [
          { key: "Content-Disposition", value: "attachment" },
          { key: "x-user-content", value: "1" },
        ],
      },
    ];
  },
  async redirects() {
    return [{ source: "/old-admin", destination: "/admin", permanent: false }];
  },
};
