import vinext from "vinext";

export default {
  root: "site",
  plugins: [
    vinext({
      appDir: "frontend",
      // site/.env.production turns typedRoutes on: next.config sees the
      // dotenv files of the Vite config's root, not the CLI's.
      nextConfig: () => ({ typedRoutes: process.env.VINEXT_TEST_TYPED_ROUTES === "true" }),
    }),
  ],
};
