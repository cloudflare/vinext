// No default export: Next.js's /_not-found root segment holds the app
// directory's forbidden file with `experimental.authInterrupts`, so a route
// miss throws `The default export is not a React Component in
// "/_not-found/forbidden"` even though no page route lists it.
export const a = 1;
