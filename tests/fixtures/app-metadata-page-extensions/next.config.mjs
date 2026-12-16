// Next.js 16.2.7 (webpack and Turbopack) builds dynamic metadata routes only
// from files with one of the `pageExtensions`: app/sitemap.mjs is served at
// /sitemap.xml, while app/icon.js and app/robots.js are no routes, so /icon
// and /robots.txt 404.
export default {
  pageExtensions: ["tsx", "jsx", "mjs"],
};
