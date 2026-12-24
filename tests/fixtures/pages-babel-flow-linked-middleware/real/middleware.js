// @flow
// middleware.js links here. An exact object type is Flow-only syntax: it
// doesn't parse as TypeScript, so vinext can't read this middleware's exports
// before Babel runs.
type Matcher = {| matcher: string |};

export const config: Matcher = { matcher: "/" };

export function middleware() {}
