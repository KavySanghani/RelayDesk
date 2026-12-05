import { useEffect, useState } from "react";
import { type ExpectedSession, relayApi } from "../api/client";

export function EnrichmentStatus({ workspaceId, expected, offline, snapshot }: {
  workspaceId: string;
  expected: ExpectedSession;
  offline: boolean;
  snapshot: string | undefined;
}) {
  const { ownerId, sessionInstance } = expected;
  const key = `${ownerId}:${sessionInstance}:${workspaceId}:${snapshot}`;
  type Result = Awaited<ReturnType<typeof relayApi.enrichment>>;
  const [status, setStatus] = useState<{ key: string; result: Result | null }>();
  useEffect(() => {
    if (offline || !snapshot) return;
    const request = new AbortController();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(3_000)]);
    void relayApi.enrichment(workspaceId, signal, { ownerId, sessionInstance }).then((result) => {
      if (!request.signal.aborted && result.workspaceId === workspaceId) setStatus({ key, result });
    }).catch(() => {
      if (!request.signal.aborted) setStatus({ key, result: null });
    });
    return () => request.abort();
  }, [key, offline, ownerId, sessionInstance, snapshot, workspaceId]);
  if (offline) return <span>Local rules and calculator · Offline</span>;
  if (!snapshot || status?.key !== key) return null;
  const current = status.result;
  return <output>{current?.digest === "verified" ? "Python rule check verified" : "Built-in rules · Optional check unavailable"}
    {current?.scenario === "verified" ? " · Scenario calculation verified" : current?.scenario === "fallback" ? " · Built-in calculator" : ""}</output>;
}
