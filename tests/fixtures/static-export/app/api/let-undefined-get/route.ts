// GET is exported with `let` as undefined, so Next.js's `userland["GET"]`
// check doesn't see one: no static-config error, and nothing is written.
export let GET = undefined;
