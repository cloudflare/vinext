import type { Shape } from "./shape";

export type Unit = "px" | "rem";

export function area(shape: Shape): number {
  return Math.PI * shape.radius * shape.radius;
}
