import vinext from "vinext";

export default {
  plugins: [vinext()],
  // Left for the runtime to provide, as in a Worker build: the local Node
  // build gets vinext's build-time stub, whose bindings throw.
  build: { rolldownOptions: { external: ["cloudflare:workers"] } },
};
