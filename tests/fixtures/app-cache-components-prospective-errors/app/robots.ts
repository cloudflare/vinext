import type { MetadataRoute } from "next";

let calls = 0;

// Never throws: rendered once.
export default function robots(): MetadataRoute.Robots {
  calls += 1;
  return { rules: { userAgent: "*", allow: `/robots-call-${calls}` } };
}
