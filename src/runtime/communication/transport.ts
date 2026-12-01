import type { NodeType } from "../../contracts/index.js";
import { ContextError } from "../../worker/context/validation.js";
import { InferError } from "../../worker/infer/validation.js";
import { MemoryError } from "../../worker/memory/validation.js";
import type { WorkerType } from "../../worker/node.js";
import type { Payload } from "../artifact.js";

export interface WorkerAddress {
  readonly workerId: string;
  readonly workerType: WorkerType;
  readonly hostId: string;
  readonly processId: string;
}

export interface ExecutionScope {
  readonly executionId?: string;
  readonly graphId: string;
  readonly runId: string;
  readonly nodeId: string;
}

export interface InvokeOptions {
  readonly workerId?: string;
  readonly signal?: AbortSignal;
}

export interface InvocationEnvelope {
  readonly operationId?: string;
  readonly id: string;
  readonly source?: WorkerAddress;
  readonly target: WorkerAddress;
  readonly node: NodeType;
  readonly payload: Payload;
  readonly execution?: ExecutionScope;
}

export interface InvocationResult {
  readonly invocationId: string;
  readonly payload: Payload;
}

export type TransportErrorCode = "CHANNEL_CLOSED" | "WORKER_EXITED" | "TIMEOUT" | "COMMUNICATION_ERROR"
  | "INVALID_REQUEST" | "REMOTE_ERROR" | "INVALID_RESPONSE";
/** Whether this attempt could have produced external effects. */
export type InvocationStatus = "not_sent" | "outcome_unknown";

export interface RemoteWorkerError {
  readonly name: "ContextError" | "InferError" | "MemoryError";
  readonly code: string;
}

export function readRemoteError(value: unknown): RemoteWorkerError | undefined {
  if (!value || typeof value !== "object" || !("name" in value) || !("code" in value)) return;
  const { name, code } = value;
  if ((name === "ContextError" || name === "InferError" || name === "MemoryError") && typeof code === "string" && code.length > 0)
    return { name, code };
}

export function workerFailure(error: unknown) {
  const typed = error instanceof ContextError || error instanceof InferError || error instanceof MemoryError;
  return { error: "Worker invocation failed", remote: typed ? readRemoteError(error) : undefined };
}

export type TransportErrorOptions = ErrorOptions & { remote?: RemoteWorkerError | undefined };
export class TransportError extends Error {
  readonly invocationId: string;
  readonly workerId: string;
  readonly remote?: RemoteWorkerError;
  constructor(readonly code: TransportErrorCode, readonly status: InvocationStatus,
    envelope: InvocationEnvelope, message: string, options?: TransportErrorOptions) {
    super(message, options);
    this.name = "TransportError";
    this.invocationId = envelope.id;
    this.workerId = envelope.target.workerId;
    if (options?.remote) this.remote = options.remote;
  }
}

/** Adapter owns IPC/RPC encoding, network errors and authentication. */
export interface InvokeTransport {
  readonly id: string;
  /** A known unavailable route is excluded from new calls to all Workers on it. */
  readonly available?: boolean;
  /** Optional notification when this route becomes unavailable. Returns an unsubscribe function. */
  onUnavailable?(listener: () => void): () => void;
  invoke(envelope: InvocationEnvelope, options?: { signal?: AbortSignal }): Promise<InvocationResult>;
}

export interface RemoteWorker {
  readonly address: WorkerAddress;
  readonly capabilities: readonly NodeType[];
  readonly transportId: string;
  /** Caller-side concurrency limit; the receiver enforces its own limit too. */
  readonly concurrency?: number;
}
