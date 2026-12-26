// Stand-in for the artifact the Relay compiler generates for `mdxQuery`.
const node = {
  kind: "Request",
  params: {
    cacheID: "pages-relay-compiler-mdxQuery-artifact",
    id: null,
    metadata: {},
    name: "mdxQuery",
    operationKind: "query",
    text: "query mdxQuery {\n  greeting\n}\n",
  },
};

export default node;
