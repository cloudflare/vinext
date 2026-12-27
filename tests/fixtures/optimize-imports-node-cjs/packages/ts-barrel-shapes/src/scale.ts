import type { Shape } from "./shape.js";

export function scale(shape: Shape, factor: number): Shape {
  return { radius: shape.radius * factor };
}
