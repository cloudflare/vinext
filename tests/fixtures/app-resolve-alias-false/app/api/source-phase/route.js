import { values } from "../../../lib/source-phase.js";

export function GET() {
  return Response.json(values);
}
