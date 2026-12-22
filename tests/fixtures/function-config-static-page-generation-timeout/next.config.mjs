// A function-form config that derives staticPageGenerationTimeout from the
// defaultConfig Next.js passes it (default 60 seconds).
export default (phase, { defaultConfig }) => ({
  staticPageGenerationTimeout: defaultConfig.staticPageGenerationTimeout / 2,
});
