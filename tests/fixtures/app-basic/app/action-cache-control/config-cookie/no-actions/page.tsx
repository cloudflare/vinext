// Owns no Server Action, so an action posted here is forwarded to the parent
// page. next.config.ts gives both paths the same config Set-Cookie.
export default function ActionCacheControlConfigCookieNoActionsPage() {
  return <p id="action-cache-control-config-cookie-no-actions">no actions</p>;
}
