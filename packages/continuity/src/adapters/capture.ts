import type { OwnerRepository } from "../storage/repository.js";
import type { EnqueueIntent, OwnerFence } from "../storage/types.js";

export type CaptureTiming = "immediate" | "debounce" | "throttle";
export type CaptureState = "volatile" | "saving" | "saved" | "failed";

type Job = {
  intents: EnqueueIntent[];
  offset: number;
  saving: boolean;
  timer?: ReturnType<typeof setTimeout>;
};
type Listener = (key: string, state: CaptureState) => void;

export class DurableCapture {
  private readonly jobs = new Map<string, Job>();
  private readonly states = new Map<string, CaptureState>();
  private readonly listeners = new Set<Listener>();
  private writes: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(private readonly repository: OwnerRepository, private readonly fence: OwnerFence) {}

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  status(key: string): CaptureState | null {
    return this.states.get(key) ?? null;
  }

  copyable(key: string): string | null {
    const job = this.jobs.get(key);
    return job ? JSON.stringify(job.intents.slice(job.offset).map((intent) => intent.payload), null, 2) : null;
  }

  stage(key: string, intents: readonly EnqueueIntent[], timing: CaptureTiming): void {
    if (this.closed || intents.length === 0) return;
    const job = this.jobs.get(key) ?? { intents: [], offset: 0, saving: false };
    for (const intent of intents) {
      const tail = job.intents.at(-1);
      if (
        tail && job.intents.length > job.offset + Number(job.saving) &&
        tail.workspaceId === intent.workspaceId && tail.entityId === intent.entityId &&
        tail.entityType === intent.entityType && intent.entityType !== "workflow" &&
        !tail.expectedRefs && !intent.expectedRefs
      ) {
        job.intents[job.intents.length - 1] = {
          ...intent, payload: { ...tail.payload, ...intent.payload },
        } as EnqueueIntent;
      } else {
        job.intents.push(intent);
      }
    }
    this.jobs.set(key, job);
    if (job.timer !== undefined && timing !== "throttle") {
      clearTimeout(job.timer);
      delete job.timer;
    }
    this.publish(key, "volatile");
    if (timing === "immediate") void this.flush(key);
    else if (job.timer === undefined) {
      job.timer = setTimeout(() => { void this.flush(key); }, timing === "debounce" ? 280 : 250);
    }
  }

  flush(key?: string): Promise<boolean> {
    const write = this.writes.then(async () => {
      if (this.closed) return false;
      const keys = key === undefined ? [...this.jobs.keys()] : [key];
      let saved = true;
      for (const target of keys) {
        const job = this.jobs.get(target);
        if (!job) continue;
        if (job.timer !== undefined) clearTimeout(job.timer);
        delete job.timer;
        this.publish(target, "saving");
        job.saving = true;
        try {
          while (job.offset < job.intents.length) {
            const intent = job.intents[job.offset];
            if (!intent) break;
            await this.repository.enqueue(this.fence, intent);
            job.offset += 1;
          }
          if (job.offset === job.intents.length) {
            this.jobs.delete(target);
            this.publish(target, "saved");
          } else {
            this.publish(target, "volatile");
          }
        } catch {
          saved = false;
          this.publish(target, "failed");
        } finally {
          job.saving = false;
        }
      }
      return saved;
    });
    this.writes = write.catch(() => undefined);
    return write;
  }

  close(): void {
    this.closed = true;
    for (const job of this.jobs.values()) {
      if (job.timer !== undefined) clearTimeout(job.timer);
    }
    this.listeners.clear();
  }

  private publish(key: string, state: CaptureState): void {
    this.states.set(key, state);
    for (const listener of this.listeners) listener(key, state);
  }
}
