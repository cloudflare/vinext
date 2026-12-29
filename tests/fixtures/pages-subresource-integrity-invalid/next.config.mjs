/** @type {import('next').NextConfig} */
export default {
  experimental: {
    // Not a hash Node supports: the build fails, as in Next.js, even though
    // only the App Router renders integrity.
    sri: { algorithm: "not-a-hash" },
  },
};
