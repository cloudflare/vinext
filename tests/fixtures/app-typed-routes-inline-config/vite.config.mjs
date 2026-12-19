import vinext from "vinext";

export default {
  plugins: [vinext({ appDir: "frontend", nextConfig: { typedRoutes: true } })],
};
