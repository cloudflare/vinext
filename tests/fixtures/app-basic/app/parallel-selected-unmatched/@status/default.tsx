// Next.js 16.4's strict route matching requires every slot to render the
// layout's URLs. On soft navigations an unmatched slot still keeps what it
// showed; this default renders only on a hard load.
export default function Default() {
  return null;
}
