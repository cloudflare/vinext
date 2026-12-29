// Stand-in for relay-runtime's `graphql` tag, which throws by design when the
// Relay compiler transform did not replace the tagged template at build time.
export function graphql() {
  throw new Error(
    "graphql: Unexpected invocation at runtime. Either the Babel transform " +
      "was not set up, or it failed to identify this call site.",
  );
}
