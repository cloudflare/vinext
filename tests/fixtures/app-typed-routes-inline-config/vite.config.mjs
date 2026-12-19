import vinext from "vinext";

export default {
  root: "site",
  plugins: [vinext({ appDir: "frontend", nextConfig: { typedRoutes: true } })],
};
