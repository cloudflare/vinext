import ErrorPage from "next/error";

// Inherits next/error's getInitialProps and origGetInitialProps, which
// `next build` treats as the default (build/utils.ts hasCustomGetInitialProps).
// Without a pages/404 it renders `_error` as the static 404 (build/index.ts),
// whose render rejects getStaticPaths on a page without dynamic segments.
export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default class CustomError extends ErrorPage {}
