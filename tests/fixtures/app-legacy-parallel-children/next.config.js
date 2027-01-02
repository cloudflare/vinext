// Restores the legacy implicit children slot on every layout with parallel
// slots, as Next.js's temporary escape hatch does.
export default {
  experimental: {
    explicitParallelRouteChildren: false,
  },
};
