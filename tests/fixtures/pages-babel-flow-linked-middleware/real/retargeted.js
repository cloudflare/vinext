// @flow
// What middleware.js links to once a test retargets it in dev. Like
// real/middleware.js, it uses an exact object type, which only Babel can parse.
type Matcher = {| matcher: string |};

export const config: Matcher = { matcher: "/" };

export function middleware() {}
