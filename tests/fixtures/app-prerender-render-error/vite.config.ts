import vinext from "vinext";

export default {
  plugins: [vinext({ prerender: { routes: "*" } })],
  // `app/dynamic-error-binding` imports `cloudflare:workers`, which the build
  // prerender's loader stubs as it does for a Cloudflare build.
  build: { rolldownOptions: { external: ["cloudflare:workers"] } },
};
