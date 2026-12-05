import type { PullResponse, PushResponse } from "@relaydesk/contracts";

export interface SyncTransport {
  verifyOwner(ownerId: string, signal: AbortSignal): Promise<void>;
  pull(input: { deviceId: string; cursor: string | null; limit: number }, signal: AbortSignal): Promise<PullResponse>;
  push(input: { body: string; beforeSend: () => Promise<void> }, signal: AbortSignal): Promise<PushResponse>;
}

export class SyncTransportError extends Error {
  constructor(
    public readonly status: number,
    public readonly retryAfterMs?: number,
    public readonly code?: string,
  ) {
    super(`Sync request failed (${status}).`);
    this.name = "SyncTransportError";
  }
}
