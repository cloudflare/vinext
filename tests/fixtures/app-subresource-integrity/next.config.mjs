/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    sri: {
      algorithm: "sha384",
    },
  },
};

export default nextConfig;
