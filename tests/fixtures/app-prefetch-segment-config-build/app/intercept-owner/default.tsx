// An interception host's children branch is a synthetic null default, never
// this file, so a Next.js build doesn't parse it for the intercepting route.
export const prefetch = "allow-runtime";

export default function OwnerDefault() {
  return null;
}
