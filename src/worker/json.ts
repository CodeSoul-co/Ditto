import type { JsonValue } from "../contracts/common.js";

export function jsonValue(value: unknown, name: string, seen = new Set<object>()): asserts value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (typeof value !== "object") throw new Error(`${name} must be JSON-serializable`);
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    throw new Error(`${name} must contain only JSON objects and arrays`);
  }
  if (seen.has(value)) throw new Error(`${name} must not contain a cycle`);
  seen.add(value);
  for (const [key, item] of Object.entries(value)) jsonValue(item, `${name}.${key}`, seen);
  seen.delete(value);
}
