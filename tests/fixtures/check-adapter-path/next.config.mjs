// A Next.js Deployment Adapter, set both ways Next.js reads it. vinext doesn't
// run adapters, so `vinext check` reports both keys as unsupported.
export default {
  adapterPath: "./my-adapter.mjs",
  experimental: {
    adapterPath: "./my-adapter.mjs",
  },
};
