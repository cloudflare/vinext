// `robots` is a metadata route only directly under `app/`, so Next doesn't
// check this file's config.
export const revalidate = "1";

export default function robots() {
  return { rules: { userAgent: "*", allow: "/" } };
}
