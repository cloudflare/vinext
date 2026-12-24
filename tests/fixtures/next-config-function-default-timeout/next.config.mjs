// A function-form config reads Next.js's `defaultConfig.staticPageGenerationTimeout`
// (60), as `next build` passes it.
export default (_phase, { defaultConfig }) => ({
  staticPageGenerationTimeout: defaultConfig.staticPageGenerationTimeout * 2,
});
