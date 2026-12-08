// Next.js 16.4 only raises MissingDefaultParallelRouteError with the legacy
// loose route matching; strict matching (the default) prunes these routes.
export default {
  deprecated: {
    looseRouteMatching: true,
  },
};
