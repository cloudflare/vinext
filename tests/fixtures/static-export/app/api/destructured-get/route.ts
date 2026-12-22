// GET is bound by destructuring, so the build can't read its value. Here it is
// undefined, as Next.js's `userland["GET"]` check sees it: no static-config
// error, and nothing is written.
export const { GET } = {} as { GET?: () => Response };
