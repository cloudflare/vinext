// Builds through the Vite CLI, as scripts/e2e-deploy.sh does for Next.js
// deploy-suite apps, so build errors carry the CLI's formatting.
import vinext from "../../../packages/vinext/dist/index.js";

export default {
  plugins: [vinext()],
};
