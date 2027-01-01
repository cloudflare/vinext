// An edge page that throws while rendering. In development, Next.js's edge
// entry rethrows (build/templates/edge-ssr.ts), the dev sandbox tags the error
// `edge-server`, and the dev server renders `_error` with it, so its
// __NEXT_DATA__.err is errorToJSON with `source: "edge-server"`.
export default function EdgeThrows(): never {
  throw new Error("intentional development edge render throw");
}

export const config = { runtime: "experimental-edge" };
