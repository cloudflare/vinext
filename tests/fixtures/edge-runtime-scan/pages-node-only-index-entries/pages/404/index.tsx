// `getPageFromPath` drops the trailing `/index`, so Next.js runs this entry on
// Node.js whatever runtime it exports.
export const config = { runtime: "experimental-edge" };

export default function Entry() {
  return null;
}
