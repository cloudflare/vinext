// An ambient GET is erased from the loaded module, so Next.js's
// `userland["GET"]` check doesn't see one: no static-config error, and
// nothing is written.
export declare const GET: () => Response;
