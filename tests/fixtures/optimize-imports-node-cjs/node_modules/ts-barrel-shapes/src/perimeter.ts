import type { Shape } from "./shape";

export interface PerimeterOptions {
  precision?: number;
}

export function perimeter(shape: Shape, options: PerimeterOptions = {}): number {
  const value = 2 * Math.PI * shape.radius;
  return options.precision === undefined ? value : Number(value.toFixed(options.precision));
}
