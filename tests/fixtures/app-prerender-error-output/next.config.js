// With trailingSlash the prerender requests `/page-throws/`, but `next build`
// logs the export path, `/page-throws`.
export default {
  trailingSlash: true,
};
