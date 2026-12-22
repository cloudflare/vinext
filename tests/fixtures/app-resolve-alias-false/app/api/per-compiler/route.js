// next.config.mjs's webpack hook aliases 'per-compiler-lib/client' to `false`
// for the client compiler and 'per-compiler-lib/server' for the server
// compiler. A route handler runs on the server.
import * as clientFalse from "per-compiler-lib/client";
import { value as serverFalseValue } from "per-compiler-lib/server";

export function GET() {
  return Response.json({
    clientFalse,
    serverFalseIsUndefined: serverFalseValue === undefined,
  });
}
