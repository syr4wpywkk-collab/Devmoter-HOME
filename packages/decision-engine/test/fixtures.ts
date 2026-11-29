import type { DecisionProblem } from "../src/index.ts";

export function laptopProblem(): DecisionProblem {
  return {
    options: [
      { id: "a", name: "Laptop A" },
      { id: "b", name: "Laptop B" },
      { id: "c", name: "Laptop C" },
    ],
    criteria: [
      { id: "price", name: "Price", weight: 40, direction: "cost", scale: { kind: "numeric", min: 0, max: 2000, unit: "USD" } },
      { id: "perf", name: "Performance", weight: 40, direction: "benefit", scale: { kind: "ordinal", levels: ["poor", "fair", "good", "great", "excellent"] } },
      { id: "battery", name: "Battery", weight: 20, direction: "benefit", scale: { kind: "numeric", min: 0, max: 20, unit: "h" } },
    ],
    matrix: {
      a: { price: { value: 1600, source: "manual" }, perf: { value: 4, source: "manual" }, battery: { value: 10, source: "manual" } },
      b: { price: { value: 800, source: "manual" }, perf: { value: 2, source: "manual" }, battery: { value: 12, source: "manual" } },
      c: { price: { value: 1200, source: "manual" }, perf: { value: 3, source: "manual" }, battery: { value: 8, source: "manual" } },
    },
  };
}
