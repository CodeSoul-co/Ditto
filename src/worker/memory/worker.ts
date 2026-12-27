import { randomUUID } from "node:crypto";
import { defineWorker, type WorkerDefinition } from "../define-worker.js";
import type { WorkerContext } from "../execution-context.js";
import type { NodeResult } from "../../contracts/node-result.js";
import { snapshotStore } from "./providers/snapshot.js";
import type { MemoryResources } from "./providers/store.js";
import type { MemoryNode, MemoryInput, MemoryOutput } from "./contracts.js";
import type { MemoryDefaults, MemoryCallOptions, MemoryItem } from "./types.js";
import { check, MemoryError, validateInput, validateOutput, integer } from "./validation.js";
import { getNode } from "./get/node.js";
import { queryNode } from "./query/node.js";
import { searchNode } from "./search/node.js";
import { writeNode } from "./write/node.js";
import { updateNode } from "./update/node.js";
import { deleteNode } from "./delete/node.js";

export interface MemoryOptions extends Omit<MemoryResources, "store"> {
  /** Pass an authorized array for built-in, read-only GET, QUERY and SEARCH. */
  readonly store: MemoryResources["store"] | readonly MemoryItem[];
  readonly defaults?: MemoryDefaults;
  readonly concurrency?: number;
}
const handlers = {
  "MEMORY.GET": getNode, "MEMORY.QUERY": queryNode, "MEMORY.SEARCH": searchNode,
  "MEMORY.WRITE": writeNode, "MEMORY.UPDATE": updateNode, "MEMORY.DELETE": deleteNode,
};

function bind({ store, search }: MemoryOptions): MemoryResources {
  if ("get" in store) return search === undefined ? { store } : { store, search };
  check(search === undefined, "Snapshot search cannot be overridden");
  return { store: snapshotStore(store) };
}

/** Both SDK and Runtime bind the same source before any Node executes. */
export function createMemory(options: MemoryOptions) {
  const configuredDefaults = Object.freeze({ ...options.defaults });
  for (const [key, value] of Object.entries(configuredDefaults)) integer(value, key);
  const resources = bind(options);

  async function execute<N extends MemoryNode>(
    node: N, input: MemoryInput<N>, defaults: MemoryDefaults & MemoryCallOptions = {},
  ): Promise<NodeResult<MemoryOutput<N>>> {
    const base = { executionId: randomUUID(), node };
    try {
      defaults.signal?.throwIfAborted();
      if (!Object.hasOwn(handlers, node)) throw new MemoryError("UNKNOWN_NODE", "Unknown MEMORY node");
      const op = node.slice(7).toLowerCase();
      if (node === "MEMORY.QUERY" || node === "MEMORY.SEARCH") {
        // Validate before defaulting so explicit invalid values never become defaults.
        validateInput(op, input);
        const limit = node === "MEMORY.QUERY"
          ? configuredDefaults.queryLimit ?? defaults.queryLimit ?? 100
          : configuredDefaults.searchLimit ?? defaults.searchLimit ?? 10;
        input = { ...input, limit: (input as { limit?: number }).limit ?? limit };
      }
      // Type erasure is confined to the heterogeneous handler dispatch.
      const handler = handlers[node] as (value: MemoryInput<N>, resources: MemoryResources, options: MemoryCallOptions) => Promise<MemoryOutput<N>>;
      const output = await handler(input, resources, { ...(defaults.runtime ? { runtime: defaults.runtime } : {}), ...(defaults.signal ? { signal: defaults.signal } : {}) });
      defaults.signal?.throwIfAborted();
      validateOutput(op, output, input);
      return { ...base, status: "success", output };
    } catch (error) {
      if (defaults.signal?.aborted) return { ...base, status: "cancelled", error: { code: "MEMORY_CANCELLED", message: "Memory operation cancelled" } };
      return { ...base, status: "failed", error: error instanceof MemoryError
        ? { code: error.code, message: error.message }
        : { code: "MEMORY_BACKEND_ERROR", message: "Memory backend operation failed" } };
    }
  }
  return {
    execute,
    get: (input: MemoryInput<"MEMORY.GET">, options: MemoryCallOptions = {}) => execute("MEMORY.GET", input, options),
    query: (input: MemoryInput<"MEMORY.QUERY">, options: MemoryCallOptions = {}) => execute("MEMORY.QUERY", input, options),
    search: (input: MemoryInput<"MEMORY.SEARCH">, options: MemoryCallOptions = {}) => execute("MEMORY.SEARCH", input, options),
    write: (input: MemoryInput<"MEMORY.WRITE">, options: MemoryCallOptions = {}) => execute("MEMORY.WRITE", input, options),
    update: (input: MemoryInput<"MEMORY.UPDATE">, options: MemoryCallOptions = {}) => execute("MEMORY.UPDATE", input, options),
    delete: (input: MemoryInput<"MEMORY.DELETE">, options: MemoryCallOptions = {}) => execute("MEMORY.DELETE", input, options),
  };
}

export function createMemoryWorker(options: MemoryOptions): WorkerDefinition {
  const memory = createMemory(options);
  return defineWorker({
    type: "MEMORY",
    resources: () => memory,
    ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
    nodes: Object.fromEntries(Object.keys(handlers).map(node => [node,
      (input: never, ctx: WorkerContext<typeof memory>) =>
        ctx.resources.execute(node as MemoryNode, input, { ...ctx.services.config.memory, runtime: ctx, ...(ctx.signal ? { signal: ctx.signal } : {}) }),
    ])),
  });
}
