import vinext from "vinext";

// The plugin's config hook loads next.config under the NODE_ENV the command
// set, whatever the Vite config does to it.
process.env.NODE_ENV = "set-by-vite-config";

export default {
  root: "site",
  // Without a --mode flag, Vite runs in the config's mode.
  mode: "staging",
  plugins: [
    vinext({
      appDir: "frontend",
      // site/.env.staging turns typedRoutes on: next.config sees the dotenv
      // files of the Vite config's root and mode, not the CLI's.
      nextConfig: () => ({
        typedRoutes:
          process.env.VINEXT_TEST_TYPED_ROUTES === "true" &&
          process.env.NODE_ENV !== "set-by-vite-config",
      }),
    }),
  ],
};
