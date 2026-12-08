import type { ComponentType, ReactNode } from "react";

export { default } from "../upstream/error";
export type { ErrorProps } from "../upstream/error";

// Next.js 16.3 stabilized catchError and retry.
// https://github.com/vercel/next.js/blob/v16.3.6/packages/next/src/client/components/catch-error.tsx
// Next.js 16.4.6's next/error exports only the default and catchError
// (packages/next/error.js, error.d.ts): the pre-16.3 unstable_catchError is
// not a public name, so it is not declared here.
export type ErrorInfo = {
  error: unknown;
  reset: () => void;
  retry: () => void;
};

// oxlint-disable-next-line typescript/no-explicit-any -- Match Next.js's public generic constraint exactly.
type UserProps = Record<string, any>;

export declare function catchError<P extends UserProps>(
  fallback: (props: P, errorInfo: ErrorInfo) => ReactNode,
): ComponentType<P & { children?: ReactNode }>;
