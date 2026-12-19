export default {
  async headers() {
    return [{ source: "/:path*", headers: [{ key: "x-fixture", value: "1" }] }];
  },
};
