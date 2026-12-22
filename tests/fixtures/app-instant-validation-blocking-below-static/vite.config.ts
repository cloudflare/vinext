import vinext from "vinext";

// Prerender every route, as `next build` does, so build-time validation runs.
export default {
  plugins: [vinext({ prerender: { routes: "*", concurrency: 1 } })],
};
