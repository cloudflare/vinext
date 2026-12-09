// The Workers runtime globals this app's WebSocket routes use. A Cloudflare
// project types them with `wrangler types` (or @cloudflare/workers-types);
// the build type checks the app like `next build`, so they are declared here.
interface WorkersWebSocket extends WebSocket {
  accept(): void;
}

declare class WebSocketPair {
  0: WorkersWebSocket;
  1: WorkersWebSocket;
}
