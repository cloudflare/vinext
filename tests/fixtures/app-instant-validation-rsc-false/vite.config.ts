import rsc from "@vitejs/plugin-rsc";
import vinext from "vinext";

// The app registers @vitejs/plugin-rsc itself, so SSR preloads every client
// reference. Prerender every route, as `next build` does.
export default {
  plugins: [
    vinext({ rsc: false, prerender: { routes: "*", concurrency: 1 } }),
    rsc({
      entries: {
        rsc: "virtual:vinext-rsc-entry",
        ssr: "virtual:vinext-app-ssr-entry",
        client: "virtual:vinext-app-browser-entry",
      },
    }),
  ],
};
