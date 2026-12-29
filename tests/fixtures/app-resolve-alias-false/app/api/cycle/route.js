import { readDuringCycle } from "../../../lib/cycle-a.js";

export function GET() {
  return Response.json(readDuringCycle);
}
