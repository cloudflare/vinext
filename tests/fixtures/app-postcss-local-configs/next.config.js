/** @type {import('next').NextConfig} */
module.exports = {
  transpilePackages: ["css-pkg"],
  experimental: {
    turbopackLocalPostcssConfig: true,
  },
};
