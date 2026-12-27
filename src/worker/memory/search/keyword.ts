import { stateDigest } from "../../../runtime/checkpoint.js";
import { jsonValue } from "../../json.js";
import type { MemoryItem, MemorySearchResult } from "../types.js";
import { check, MemoryError } from "../validation.js";
import type { MemorySearchInput } from "./types.js";

function terms(value: unknown, single: boolean, limit = Infinity) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const words = new Set<string>();
  // Overlapping Han pairs match within unsegmented text. Other words require a whole token.
  const pattern = single ? /\p{Script=Han}/gu : /(?=(\p{Script=Han}{2}))|[[\p{L}\p{N}]--\p{Script=Han}]+/gv;
  for (const [word, pair] of text.normalize("NFKC").toLowerCase().matchAll(pattern)) {
    words.add(pair ?? word);
    if (words.size === limit) break;
  }
  return words;
}

function contentKey(content: unknown) {
  // Preserve case, JSON types and array order when deciding identity.
  return stateDigest(typeof content === "string" ? content.normalize().trim().replace(/\s+/gu, " ") : content);
}

export function keywordSearch(items: readonly MemoryItem[], input: MemorySearchInput): MemorySearchResult[] {
  const { query, strategy, filter, options, limit = 10 } = input;
  check(strategy === undefined || strategy === "keyword", "Snapshot search supports keyword only");
  check(filter === undefined && options === undefined, "Snapshot search does not support filters or options");
  check(query != null && (typeof query !== "string" || query.trim()), "A nonempty query is required");
  const single = typeof query === "string" && /^\p{Script=Han}$/u.test(query.trim());
  try { jsonValue(query, "query"); }
  catch { throw new MemoryError("INVALID_INPUT", "Expected a JSON query"); }
  const words = terms(query, single, 64);
  if (!words.size) return [];
  const hits = [];
  for (const memory of items) {
    const name = terms(memory.key ?? "", single), body = terms(memory.content, single);
    let score = 0;
    for (const word of words) score += name.has(word) ? 3 : body.has(word) ? 1 : 0;
    if (score) hits.push({ memory, score });
  }
  // Stable ties preserve the caller's ordering. Limit after deduplication to fill the page.
  const seen = new Set<string>(), results = [];
  for (const hit of hits.sort((a, b) => b.score - a.score)) {
    const key = contentKey(hit.memory.content);
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(hit);
    if (results.length === limit) break;
  }
  return results;
}
