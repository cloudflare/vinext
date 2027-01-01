// Imported with import("./dynamic-client.js", { with: { type: "text" } }) from
// a client component. Turbopack drops the options of a dynamic import(), so
// this runs as JavaScript in the browser too.
export default "executed as JavaScript in the client";
