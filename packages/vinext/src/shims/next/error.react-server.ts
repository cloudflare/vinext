/**
 * Public `next/error` in the react-server layer.
 *
 * Next.js aliases the entry to dist/api/error.react-server there
 * (packages/next/src/build/create-compiler-aliases.ts:314), whose only
 * export is `catchError`. See shims/next/navigation.ts.
 */

export { catchError } from "../error.react-server.js";
