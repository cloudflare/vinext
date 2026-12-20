// A renderer preset of the app's own, which it picks for Nitro's prerender
// instance from the prerender:config hook.
export default {
  extends: "nitro-prerender",
  _meta: { name: "app-prerender" },
};
