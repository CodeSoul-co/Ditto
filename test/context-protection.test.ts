import assert from "node:assert/strict";
import test from "node:test";
import { ContextError, createContext, createContextWorker, createDitto, type ContextItem } from "../src/index.js";

const budgetError = (e: unknown) => e instanceof ContextError && e.code === "BUDGET_UNSATISFIABLE";
const providerError = (e: unknown) => e instanceof ContextError && e.code === "INVALID_PROVIDER_OUTPUT";
const required: ContextItem = { id: "goal", content: { text: "keep my goal" }, source: { uri: "urn:user:goal" }, metadata: { protected: true } };
const pair: ContextItem[] = [
  { id: "call", content: "request", metadata: { callId: "c1" } },
  { id: "result", content: "receipt", metadata: { callId: "c1" } },
];

test("SELECT preserves each protection flag or fails an impossible item/token budget", async () => {
  for (const metadata of [{ protected: true }, { safety: true }, { currentGoal: true }, { pending: true }, { role: "system" }]) {
    const context = { items: [{ ...required, metadata }, { id: "optional", content: "evidence" }] };
    const client = createContext({ services: { tokenEstimator: { estimate: () => 2 } } });
    assert.deepEqual((await client.select({ context, purpose: "infer", limit: 1 })).selectedItemIds, ["goal"]);
    await assert.rejects(client.select({ context, purpose: "infer", limit: 0 }), budgetError);
    await assert.rejects(client.select({ context, purpose: "infer", maxTokens: 1 }), budgetError);
  }
  const tokenLimited = createContext({ policy: { maxTokens: 1 }, services: { tokenEstimator: { estimate: () => 2 } } });
  await assert.rejects(tokenLimited.select({ context: { items: [required] }, purpose: "infer", maxTokens: 10 }), budgetError);
  const client = createContext({ policy: { maxItems: 1 } });
  await assert.rejects(client.select({ context: { items: [required, { ...required, id: "goal2" }] }, purpose: "infer" }), budgetError);
});

test("SELECT keeps protected input alongside provider evidence and never splits tool groups", async () => {
  const client = createContext({ services: { selector: { select: async () => [{ id: "evidence", content: "retrieved" }] } } });
  const selected = await client.select({ context: { items: [required] }, purpose: "infer", strategy: { kind: "provider", name: "test" }, limit: 2 });
  assert.deepEqual(selected.selectedItemIds, ["goal", "evidence"]);
  const context = { items: [required, ...pair] };
  assert.deepEqual((await createContext().select({ context, purpose: "infer", limit: 2 })).selectedItemIds, ["goal"]);
  assert.equal((await createContext().select({ context, purpose: "infer", limit: 3 })).selectedItemIds.length, 3);
  const protectedPair = { items: [pair[0]!, { ...pair[1]!, metadata: { callId: "c1", pending: true } }] };
  await assert.rejects(createContext().select({ context: protectedPair, purpose: "infer", limit: 1 }), budgetError);
  const partial = createContext({ services: { selector: { select: async () => [pair[0]!] } } });
  await assert.rejects(partial.select({ context: { items: pair }, purpose: "infer", strategy: { kind: "provider", name: "test" } }), providerError);
});

test("providers cannot rewrite protected content, source or metadata", async () => {
  for (const changed of [
    { ...required, content: "changed goal" },
    { ...required, source: { uri: "urn:other" } },
    { ...required, metadata: {} },
  ]) {
    const client = createContext({ services: {
      selector: { select: async () => [changed] },
      compressor: { compress: async () => ({ items: [changed] }) },
    } });
    await assert.rejects(client.select({ context: { items: [required] }, purpose: "infer", strategy: { kind: "provider", name: "test" } }), providerError);
    await assert.rejects(client.compress({ context: { items: [required] } }), providerError);
  }
  const client = createContext({ services: { compressor: { compress: async () => ({ items: [structuredClone(required)] }) } } });
  assert.deepEqual((await client.compress({ context: { items: [required] } })).items, [required]);
});

test("provider input is immutable and protected tool receipts cannot be rewritten", async () => {
  const client = createContext({ services: { compressor: { compress: async input => {
    (input.context.items[0]!.content as { text: string }).text = "mutated";
    return input.context;
  } } } });
  await assert.rejects(client.compress({ context: { items: [required] } }), TypeError);
  assert.deepEqual(required.content, { text: "keep my goal" });
  const context = { items: [{ ...pair[0]!, metadata: { callId: "c1", pending: true } }, pair[1]!] };
  await assert.rejects(createContext({ services: { compressor: { compress: async () => ({ items: [context.items[0]!, { ...pair[1]!, content: "different receipt" }] }) } } }).compress({ context }), providerError);
});

test("memory selection still excludes private protected items; Worker reports budget failure", async () => {
  const client = createContext();
  const context = { items: [{ ...required, metadata: { protected: true, private: true } }] };
  assert.deepEqual((await client.select({ context, purpose: "memory" })).selectedItemIds, []);
  const runtime = createDitto({ workers: [createContextWorker()] });
  try {
    await assert.rejects(runtime.invoke("CONTEXT.SELECT", { context: { items: [required] }, purpose: "infer", limit: 0 }), /Protected Context/);
  } finally { await runtime.close(); }
});

test("COMPRESS keeps the current turn and trims complete older turns by item and token budgets", async () => {
  const runtime = createDitto({ workers: [createContextWorker({ services: { tokenEstimator: { estimate: () => 2 } } })] });
  try {
    const context = await runtime.invoke("CONTEXT.LOAD", { sources: [
      { role: "system", content: "Policy" },
      { role: "user", content: "First" }, { role: "assistant", content: "One" },
      { role: "user", content: "Second" }, { role: "assistant", content: "Two" },
      { role: "user", content: "Third" }, { role: "tool", content: "Receipt" },
    ] });
    const fit = await runtime.invoke("CONTEXT.COMPRESS", { context, maxItems: 6 });
    assert.deepEqual(fit.items.map(item => item.content), ["Policy", "Second", "Two", "Third", "Receipt"]);
    const smaller = await runtime.invoke("CONTEXT.COMPRESS", { context, maxTokens: 8 });
    assert.deepEqual(smaller.items.map(item => item.content), ["Policy", "Third", "Receipt"]);
    assert.equal(context.items.length, 7);
    await assert.rejects(createContext().compress({ context, maxItems: 2 }), budgetError);
  } finally { await runtime.close(); }
});

test("COMPRESS joins turns linked by tool calls without binding unrelated evidence", async () => {
  const items: ContextItem[] = [
    { id: "q1", content: "ask", metadata: { role: "user" } },
    { id: "call", content: "lookup", metadata: { role: "assistant", callId: "a" } },
    { id: "note", content: "loose evidence" },
    { id: "q2", content: "clarify", metadata: { role: "user" } },
    { id: "receipt", content: "result", metadata: { role: "tool", callId: "a" } },
  ];
  const client = createContext();
  const context = { items };
  assert.deepEqual((await client.compress({ context, maxItems: 4 })).items.map(item => item.id),
    ["q1", "call", "q2", "receipt"]);
  await assert.rejects(client.compress({ context, maxItems: 3 }), budgetError);
  const updated = { items: [...items, { id: "q3", content: "next", metadata: { role: "user" } }] };
  assert.deepEqual((await client.compress({ context: updated, maxItems: 1 })).items, updated.items.slice(-1));
});

test("custom compression cannot split an older turn or drop or rewrite the latest turn", async () => {
  const context = { items: [
    { id: "old", content: "question", metadata: { role: "user" } },
    { id: "answer", content: "answer", metadata: { role: "assistant" } },
    { id: "now", content: "follow-up", metadata: { role: "user" } },
  ] };
  for (const items of [context.items.slice(1), context.items.slice(0, 2), [{ ...context.items[2]!, content: "changed" }]]) {
    const client = createContext({ services: { compressor: { compress: async () => ({ items }) } } });
    await assert.rejects(client.compress({ context }), providerError);
  }
});

test("COMPRESS waits for every outstanding action before starting a removable turn", async () => {
  const items: ContextItem[] = [
    { id: "ask", content: "compare", metadata: { role: "user" } },
    { id: "actions", content: "", metadata: { role: "assistant", actionRequests: [{ id: "a" }, { id: "b" }] } },
    { id: "a", content: "first", metadata: { role: "tool", actionRequestId: "a" } },
    { id: "follow", content: "more", metadata: { role: "user" } },
    { id: "b", content: "second", metadata: { role: "tool", actionRequestId: "b" } },
  ];
  const client = createContext();
  await assert.rejects(client.compress({ context: { items }, maxItems: 4 }), budgetError);
  items.push({ id: "next", content: "new", metadata: { role: "user" } });
  assert.deepEqual((await client.compress({ context: { items }, maxItems: 1 })).items, items.slice(-1));
});
