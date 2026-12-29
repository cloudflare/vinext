import rsc from "@vitejs/plugin-rsc";
import vinext from "vinext";

// The same app with @vitejs/plugin-rsc registered by the app itself, where the
// SSR entry has no route client reference plan.
export default {
  plugins: [
    vinext({ rsc: false, prerender: { routes: "*" } }),
    rsc({
      entries: {
        rsc: "virtual:vinext-rsc-entry",
        ssr: "virtual:vinext-app-ssr-entry",
        client: "virtual:vinext-app-browser-entry",
      },
    }),
  ],
};
