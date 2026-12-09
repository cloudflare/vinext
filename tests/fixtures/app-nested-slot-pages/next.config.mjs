// Several trees here only build under Next.js's legacy loose route matching:
// slot pages whose URLs a sibling slot or `children` can't render
// (children-slot-mirror, children-slot-override, named-sibling-optional,
// nested-only-*), which strict matching, the default in Next.js 16.4.6,
// rejects (server/lib/router-utils/normalize-catchall-routes.ts:146-215).
// app-route-graph.test.ts builds both graphs from this fixture, the loose one
// through buildLooseGraph. Next.js opts its own loose-only fixtures out the
// same way (test/e2e/app-dir/parallel-routes-leaf-segments/fixtures/*/next.config.js).
export default {
  deprecated: {
    looseRouteMatching: true,
  },
};
