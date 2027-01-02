// Shaped like the CommonJS configs Next.js e2e fixtures ship (for example
// test/e2e/app-dir/use-offline/next.config.js), and like the stub the Next.js
// deploy-mode harness generates when a fixture has no config.
/**
 * @type {import('next').NextConfig}
 */
const nextConfig = {
  cacheComponents: true,
};

module.exports = nextConfig;
