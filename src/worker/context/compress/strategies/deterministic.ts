import type { Context, ContextItem } from "../../../../contracts/common.js";
import type { ContextExecution } from "../../types.js";
import {
  booleanMetadata, estimateTokens, numericMetadata, snapshotContext,
} from "../../execution.js";
import { compressionGroups } from "../../protection.js";
import { ContextError } from "../../validation.js";
import type { ContextCompressInput } from "../types.js";

export { isProtectedContextItem } from "../../protection.js";

async function groups(items: readonly ContextItem[], execution: ContextExecution, countTokens: boolean) {
  return Promise.all(compressionGroups(items).map(async group => ({
    ...group,
    keepScore: group.items.reduce((score, item, index) => Math.max(score,
      numericMetadata(item, "priority") * 100
      + numericMetadata(item, "relevance") * 10
      + (booleanMetadata(item, "retrievable") ? -10 : 0)
      + (group.firstIndex + index) / items.length), -Infinity),
    tokens: countTokens ? (await Promise.all(group.items.map(item => estimateTokens(item.content, execution))))
      .reduce((sum, value) => sum + value, 0) : 0,
  })));
}

/** Deterministic budget enforcement. Conversation turns and tool exchanges are atomic. */
export async function deterministicCompress(
  input: ContextCompressInput,
  execution: ContextExecution,
): Promise<Context> {
  const maxItems = Math.min(input.maxItems ?? execution.policy.maxItems, execution.policy.maxItems);
  const maxTokens = execution.policy.maxTokens === undefined
    ? input.maxTokens ?? Number.POSITIVE_INFINITY
    : Math.min(input.maxTokens ?? execution.policy.maxTokens, execution.policy.maxTokens);
  const all = await groups(input.context.items, execution, Number.isFinite(maxTokens));
  const required = all.filter(group => group.required);
  const requiredItems = required.reduce((sum, group) => sum + group.items.length, 0);
  const requiredTokens = required.reduce((sum, group) => sum + group.tokens, 0);
  if (requiredItems > maxItems || requiredTokens > maxTokens) {
    throw new ContextError("BUDGET_UNSATISFIABLE", "Protected Context items exceed the requested budget");
  }
  const removed = new Set<string>();
  let itemCount = input.context.items.length;
  let tokenCount = all.reduce((sum, group) => sum + group.tokens, 0);
  const removable = all.filter(group => !group.required)
    .sort((a, b) => a.keepScore - b.keepScore || a.firstIndex - b.firstIndex);
  for (const group of removable) {
    if (itemCount <= maxItems && tokenCount <= maxTokens) break;
    for (const item of group.items) removed.add(item.id);
    itemCount -= group.items.length;
    tokenCount -= group.tokens;
  }
  return snapshotContext(input.context.items.filter(item => !removed.has(item.id)));
}
