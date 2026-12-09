/**
 * Public `next/navigation` in the react-server layer.
 *
 * Next.js aliases the entry to dist/api/navigation.react-server there
 * (packages/next/src/build/create-compiler-aliases.ts:315), an ES module
 * without a default export and without the client hooks. Only its runtime
 * names are re-exported; see shims/next/navigation.ts.
 */

export {
  ReadonlyURLSearchParams,
  RedirectType,
  forbidden,
  notFound,
  permanentRedirect,
  redirect,
  unauthorized,
  unstable_isUnrecognizedActionError,
  unstable_rethrow,
} from "../navigation.react-server.js";
