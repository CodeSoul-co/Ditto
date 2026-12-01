import { createHash, timingSafeEqual } from "node:crypto";
import type { RequestListener } from "node:http";
import type { DittoRuntime } from "../runtime.js";
import { readRemoteError, TransportError, workerFailure, type InvocationEnvelope, type InvocationResult, type InvokeTransport } from "./transport.js";

export interface HttpTransportOptions {
  readonly id: string;
  /** Full endpoint, e.g. https://worker.internal/ditto/invoke. */
  readonly url: string;
  readonly token: string;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
}
const limit = 1024 * 1024;
function checkOptions(token: string, bytes: number): void {
  if (!token.trim()) throw new Error("A Worker transport token is required");
  if (!Number.isSafeInteger(bytes) || bytes < 1) throw new Error("maxBodyBytes must be a positive integer");
}
async function readJson(body: NonNullable<Response["body"]>, maxBytes: number, envelope: InvocationEnvelope): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes)
      throw new TransportError("INVALID_RESPONSE", "outcome_unknown", envelope, "Worker response is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function createHttpTransport(options: HttpTransportOptions): InvokeTransport {
  const maxBodyBytes = options.maxBodyBytes ?? limit;
  checkOptions(options.token, maxBodyBytes);
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!options.id || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1) {
    throw new Error("HTTP transport requires an ID and timeoutMs in 1..2147483647");
  }
  const url = new URL(options.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid Worker URL");
  return {
    id: options.id,
    async invoke(envelope, invocationOptions): Promise<InvocationResult> {
      invocationOptions?.signal?.throwIfAborted();
      let body: string;
      try { body = JSON.stringify(envelope); }
      catch (cause) { throw new TransportError("INVALID_REQUEST", "not_sent", envelope, "Invalid Worker request", { cause }); }
      if (Buffer.byteLength(body) > maxBodyBytes)
        throw new TransportError("INVALID_REQUEST", "not_sent", envelope, "Worker request is too large");

      const deadline = AbortSignal.timeout(timeoutMs);
      const signal = invocationOptions?.signal ? AbortSignal.any([deadline, invocationOptions.signal]) : deadline;
      try {
        const response = await fetch(url, {
          method: "POST", redirect: "error", signal,
          headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json", "x-ditto-protocol": "1" }, body,
        });
        const ditto = response.headers.get("x-ditto-protocol") === "1";
        if (!response.ok) {
          let details: unknown;
          if (response.status === 500 && ditto && response.body) {
            // Optional error details may be absent or unreadable on an otherwise valid HTTP failure.
            details = await readJson(response.body, maxBodyBytes, envelope).catch(() => undefined);
            invocationOptions?.signal?.throwIfAborted();
          } else await response.body?.cancel();
          throw new TransportError("REMOTE_ERROR", "outcome_unknown", envelope, `Worker request failed (HTTP ${response.status})`,
            { remote: record(details) ? readRemoteError(details.remote) : undefined });
        }
        if (!ditto || !response.body) {
          await response.body?.cancel();
          throw new TransportError("INVALID_RESPONSE", "outcome_unknown", envelope, "Invalid Worker protocol response");
        }
        const result = await readJson(response.body, maxBodyBytes, envelope);
        if (!record(result) || result.invocationId !== envelope.id || !payload(result.payload))
          throw new TransportError("INVALID_RESPONSE", "outcome_unknown", envelope, "Invalid Worker result");
        return result as unknown as InvocationResult;
      } catch (cause) {
        if (cause instanceof TransportError) throw cause;
        if (signal.aborted) {
          if (signal.reason !== deadline.reason) throw signal.reason;
          throw new TransportError("TIMEOUT", "outcome_unknown", envelope, "HTTP invocation timed out", { cause });
        }
        if (cause instanceof SyntaxError)
          throw new TransportError("INVALID_RESPONSE", "outcome_unknown", envelope, "Invalid Worker JSON", { cause });
        throw new TransportError("COMMUNICATION_ERROR", "outcome_unknown", envelope, "HTTP communication failed", { cause });
      }
    },
  };
}

/** Mount on a Node HTTP(S) server. Token authorizes all locally registered capabilities. */
export function createWorkerHttpHandler(runtime: DittoRuntime, options: { token: string; maxBodyBytes?: number }): RequestListener {
  const maxBodyBytes = options.maxBodyBytes ?? limit;
  checkOptions(options.token, maxBodyBytes);
  const expected = createHash("sha256").update(`Bearer ${options.token}`).digest();
  return (request, response) => {
    const send = (status: number, value: unknown): void => {
      if (response.destroyed) return;
      response.writeHead(status, { "content-type": "application/json", "x-ditto-protocol": "1" });
      response.end(JSON.stringify(value));
    };
    void (async () => {
      if (request.url !== "/ditto/invoke" || request.method !== "POST") { send(404, { error: "Not found" }); return; }
      const actual = createHash("sha256").update(request.headers.authorization ?? "").digest();
      if (!timingSafeEqual(actual, expected)) { send(401, { error: "Unauthorized" }); return; }
      if (request.headers["x-ditto-protocol"] !== "1") { send(400, { error: "Unsupported protocol" }); return; }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        const buffer = Buffer.from(chunk as Uint8Array);
        bytes += buffer.length;
        if (bytes > maxBodyBytes) { send(413, { error: "Request too large" }); return; }
        chunks.push(buffer);
      }
      let value: unknown;
      try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { send(400, { error: "Invalid JSON" }); return; }
      if (!envelope(value)) { send(400, { error: "Invalid invocation" }); return; }
      try {
        const result = await runtime.receive(value);
        if (Buffer.byteLength(JSON.stringify(result)) > maxBodyBytes) { send(413, { error: "Response too large" }); return; }
        send(200, result);
      } catch (error) { send(500, workerFailure(error)); }
    })().catch(() => send(400, { error: "Invalid request" }));
  };
}
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function address(value: unknown): boolean {
  return record(value) && ["workerId", "workerType", "hostId", "processId"].every((key) => typeof value[key] === "string" && value[key] !== "");
}
function payload(value: unknown): boolean {
  return record(value) && (value.kind === "inline" && Object.hasOwn(value, "value")
    || value.kind === "reference" && record(value.reference) && typeof value.reference.uri === "string");
}
function envelope(value: unknown): value is InvocationEnvelope {
  return record(value) && typeof value.id === "string" && value.id !== "" && typeof value.node === "string"
    && /^[^.]+\..+$/.test(value.node) && address(value.target) && payload(value.payload)
    && (value.operationId === undefined || typeof value.operationId === "string")
    && (value.source === undefined || address(value.source))
    && (value.execution === undefined || record(value.execution)
      && (value.execution.executionId === undefined || typeof value.execution.executionId === "string")
      && ["graphId", "runId", "nodeId"].every((key) => typeof (value.execution as Record<string, unknown>)[key] === "string"));
}
