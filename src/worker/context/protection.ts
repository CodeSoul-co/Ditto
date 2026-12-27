import { isDeepStrictEqual } from "node:util";
import type { ContextItem } from "../../contracts/common.js";
import { booleanMetadata } from "./execution.js";
import { check } from "./validation.js";

export function isProtectedContextItem(item: ContextItem): boolean {
  return booleanMetadata(item, "protected") || booleanMetadata(item, "safety")
    || booleanMetadata(item, "currentGoal") || booleanMetadata(item, "pending")
    || item.metadata?.role === "system";
}

export function contextGroups(items: readonly ContextItem[]): readonly ContextItem[][] {
  const groups = new Map<string, ContextItem[]>();
  for (const item of items) {
    const callId = item.metadata?.callId;
    const key = typeof callId === "string" && callId ? `call:${callId}` : `item:${item.id}`;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()];
}

/** A call can link two turns. Join both constraints before deciding what can be dropped. */
export function compressionGroups(items: readonly ContextItem[]) {
  const parents = items.map((_, i) => i);
  const calls = new Map<string, number>(), pending = new Set<string>();
  function root(i: number): number {
    while (parents[i] !== i) {
      parents[i] = parents[parents[i]!]!;
      i = parents[i]!;
    }
    return i;
  }
  let latest: number | undefined;
  items.forEach(({ metadata }, i) => {
    const role = metadata?.role, call = metadata?.callId;
    if (role === "user") {
      if (latest !== undefined && pending.size) parents[i] = root(latest);
      latest = i;
    } else if (latest !== undefined && (role === "assistant" || role === "tool" || role === "system")) {
      parents[i] = root(latest);
    }
    if (role === "assistant" && Array.isArray(metadata?.actionRequests))
      for (const request of metadata.actionRequests) if (typeof request?.id === "string") pending.add(request.id);
    if (role === "tool" && typeof metadata?.actionRequestId === "string") pending.delete(metadata.actionRequestId);
    if (typeof call === "string" && call) {
      const first = calls.get(call);
      if (first === undefined) calls.set(call, i);
      else parents[root(i)] = root(first);
    }
  });
  const groups = new Map<number, { items: ContextItem[]; firstIndex: number; required: boolean }>();
  const current = latest === undefined ? undefined : root(latest);
  items.forEach((item, i) => {
    const key = root(i);
    const group = groups.get(key) ?? { items: [], firstIndex: i, required: key === current };
    group.items.push(item);
    group.required ||= isProtectedContextItem(item);
    groups.set(key, group);
  });
  return [...groups.values()];
}

/** Providers may select evidence but cannot split groups or change required facts. */
export function validateProtection(groups: readonly { items: ContextItem[]; required: boolean }[], output: readonly ContextItem[]): void {
  const byId = new Map(output.map(item => [item.id, item]));
  for (const { items: group, required } of groups) {
    const present = group.filter(item => byId.has(item.id));
    check(present.length === group.length || (!required && present.length === 0),
      "Provider removed protected Context or split a turn or tool group", "INVALID_PROVIDER_OUTPUT");
    if (required) check(group.every(item => isDeepStrictEqual(item, byId.get(item.id))),
      "Provider changed a protected Context item", "INVALID_PROVIDER_OUTPUT");
  }
}
