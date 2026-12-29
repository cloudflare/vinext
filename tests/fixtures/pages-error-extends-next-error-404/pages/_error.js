import ErrorPage from "next/error";

// Inherits next/error's getInitialProps and origGetInitialProps, which
// `next build` treats as the default (build/utils.ts hasCustomGetInitialProps).
// Without a pages/500 it prerenders `_error` as the static /500, whose render
// rejects getStaticPaths on a page without dynamic segments.
export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default class CustomError extends ErrorPage {}
