import { jsonValue } from "../../json.js";
import { keywordSearch } from "../search/keyword.js";
import type { MemoryItem } from "../types.js";
import { check, item, MemoryError } from "../validation.js";
import type { MemoryResources } from "./store.js";

/** Array-backed Workers see one private copy, including when callers mutate returned objects. */
export function snapshotStore(source: readonly MemoryItem[]): MemoryResources["store"] {
  const ids = new Set<string>(), keys = new Set<string>();
  for (const record of source) {
    item(record);
    check(record.content !== undefined, "Memory content is required");
    check(!ids.has(record.id), "Duplicate memory id");
    ids.add(record.id);
    if (record.key !== undefined) {
      check(!keys.has(record.key), "Duplicate memory key");
      keys.add(record.key);
    }
  }
  let items: readonly MemoryItem[];
  try {
    jsonValue(source, "memory");
    items = structuredClone(source);
  } catch { throw new MemoryError("INVALID_INPUT", "Expected JSON memory records"); }
  const deny = async () => { throw new MemoryError("READ_ONLY", "A memory snapshot is read-only"); };
  return {
    async get(input) {
      const ids = new Set(input.ids), keys = new Set(input.keys);
      return structuredClone(items.filter(m => ids.has(m.id) || (m.key !== undefined && keys.has(m.key))));
    },
    async query({ limit = 100, cursor, filter, orderBy }) {
      check(cursor === undefined && filter === undefined && orderBy === undefined, "Snapshot query accepts limit only");
      return { items: structuredClone(items.slice(0, limit)) };
    },
    async search(input) { return structuredClone(keywordSearch(items, input)); },
    write: deny, update: deny, delete: deny,
  };
}
