import { afterEach, expect, test, vi } from "vitest";
import { DurableCapture } from "../src/adapters/capture.js";
import type { OwnerRepository } from "../src/storage/repository.js";

afterEach(() => vi.useRealTimers());

test("debounces text and throttles scroll, completing the status after writes", async () => {
  vi.useFakeTimers();
  const enqueue = vi.fn().mockResolvedValue(undefined);
  const fence = { ownerId: "fixture-owner", token: "fixture-fence", generation: "fixture-generation" };
  const capture = new DurableCapture({ enqueue } as unknown as OwnerRepository, fence);
  const target = { workspaceId: "fixture-workspace", entityId: "fixture-workspace" };

  capture.stage("editor", [{ ...target, entityType: "document", payload: { body: "a" } }], "debounce");
  await vi.advanceTimersByTimeAsync(200);
  capture.stage("editor", [{ ...target, entityType: "document", payload: { body: "ab" } }], "debounce");
  await vi.advanceTimersByTimeAsync(279);
  expect(enqueue).not.toHaveBeenCalled();
  expect(capture.status("editor")).toBe("volatile");
  await vi.advanceTimersByTimeAsync(1);
  expect(enqueue).toHaveBeenCalledWith(fence, { ...target, entityType: "document", payload: { body: "ab" } });
  expect(capture.status("editor")).toBe("saved");

  capture.stage("navigation", [{ ...target, entityType: "operational", payload: { scrollRatio: 0.2 } }], "throttle");
  await vi.advanceTimersByTimeAsync(200);
  capture.stage("navigation", [{ ...target, entityType: "operational", payload: { scrollRatio: 0.8 } }], "throttle");
  await vi.advanceTimersByTimeAsync(50);
  expect(enqueue).toHaveBeenCalledTimes(2);
  expect(enqueue).toHaveBeenLastCalledWith(fence, { ...target, entityType: "operational", payload: { scrollRatio: 0.8 } });
  capture.close();
});
