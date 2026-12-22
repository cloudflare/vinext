// GET is an alias of an undefined local, so Next.js's `userland["GET"]` check
// doesn't see one: no static-config error, and nothing is written.
const handler = undefined;

export { handler as GET };
