// GET is exported as `void 0`, which is undefined, so Next.js's
// `userland["GET"]` check doesn't see one: no static-config error, and
// nothing is written.
export const GET = void 0;
