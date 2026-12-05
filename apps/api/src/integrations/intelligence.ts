import {
  calculateScenario, canonicalJson, deriveRecoveryNextActionCode, editableStageSchema, evaluateWorkflow,
  type RecoveryDigestRequest, recoveryDigestResponseSchema, type ResumeResponse, scenarioEvaluateResponseSchema,
  type WorkflowDatasetBounds,
} from "@relaydesk/contracts";
import type { z } from "zod";

function privateOrigin(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash ? url : null;
  } catch {
    return null;
  }
}

async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let bytes = 0;
  let raw = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return JSON.parse(raw + decoder.decode());
      bytes += chunk.value.byteLength;
      if (bytes > 8_192) throw new Error("Internal response exceeded its size bound.");
      raw += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export function createIntelligenceClient(config: { url?: string | undefined; secret?: string | undefined }, request = fetch) {
  const origin = config.url ? privateOrigin(config.url) : null;
  const secret = config.secret && /^[\x21-\x7e]{32,256}$/u.test(config.secret) ? config.secret : null;

  async function compute<T>(path: string, body: unknown, requestId: string, schema: z.ZodType<T>): Promise<T | null> {
    if (!origin || !secret) return null;
    try {
      const response = await request(new URL(path, origin), {
        method: "POST", body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(750),
        headers: { authorization: `Bearer ${secret}`, "x-request-id": requestId, "content-type": "application/json" },
      });
      const trusted = response.ok && response.headers.get("x-request-id") === requestId;
      if (!trusted) { await response.body?.cancel(); return null; }
      const result = schema.safeParse(await readJson(response));
      return result.success ? result.data : null;
    } catch {
      return null;
    }
  }

  return {
    async status(): Promise<"disabled" | "available" | "degraded"> {
      if (!config.url) return "disabled";
      if (!origin || !secret) return "degraded";
      try {
        const response = await request(new URL("/health/ready", origin), { redirect: "error", signal: AbortSignal.timeout(150) });
        await response.body?.cancel();
        return response.ok ? "available" : "degraded";
      } catch {
        return "degraded";
      }
    },
    async enrich({ manifest, canonical }: ResumeResponse, dataset: WorkflowDatasetBounds, requestId: string) {
      const { unmetByStage } = evaluateWorkflow(canonical, dataset);
      const scenario = canonical.entities.find((row) => row.entityType === "scenario");
      const calculator = scenario && calculateScenario(scenario.state.raw);
      const digestInput: RecoveryDigestRequest = {
        schemaVersion: 1, stage: manifest.stage,
        unmetPrerequisites: editableStageSchema.options.flatMap((stage) => unmetByStage[stage]),
        reviewRequired: canonical.entities.find((row) => row.entityType === "workflow")?.state.reviewRequired ?? false,
        lastActionKind: manifest.lastMeaningfulAction,
        counts: { charts: canonical.entities.filter((row) => row.entityType === "chart").length },
        sourceIds: [...new Set([canonical.workspace.id, ...canonical.entities.map(({ entityId }) => entityId)])].sort(),
      };
      const [digest, evaluation] = await Promise.all([
        compute("/internal/v1/recovery/digest", digestInput, requestId, recoveryDigestResponseSchema),
        calculator?.valid ? compute("/internal/v1/scenario/evaluate", {
          formulaVersion: 1, optionIds: ["rollback", "targetedMitigation"], inputs: calculator.inputs,
        }, requestId, scenarioEvaluateResponseSchema) : null,
      ]);
      const digestVerified = digest?.nextActionCode === deriveRecoveryNextActionCode(digestInput)
        && canonicalJson(digest.sourceIds) === canonicalJson(digestInput.sourceIds);
      const scenarioVerified = calculator?.valid && evaluation !== null
        && canonicalJson(calculator.results) === canonicalJson(evaluation.results);
      return {
        workspaceId: canonical.workspace.id,
        digest: digestVerified ? "verified" : "fallback",
        scenario: !calculator?.valid ? "not_applicable" : scenarioVerified ? "verified" : "fallback",
      } as const;
    },
  };
}
