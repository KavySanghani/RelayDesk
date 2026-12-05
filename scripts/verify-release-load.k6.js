import http from "k6/http";
import { check, sleep } from "k6";
import exec from "k6/execution";
import { SharedArray } from "k6/data";
import { Counter, Rate, Trend } from "k6/metrics";

const origin = "http://127.0.0.1:18121";
const endpoint = "http://ingress:8080/api/v1";
const userCount = Number(__ENV.RELAYDESK_LOAD_VUS);
const runId = __ENV.RELAYDESK_LOAD_RUN;
if (!/^[0-9a-f]{15}$/u.test(runId)) throw new Error("Missing local run identifier.");
const fixtures = new SharedArray("local release fixtures", () => JSON.parse(open("/fixtures/owners.json")));
if (![10, 50].includes(userCount) || fixtures.length < userCount) throw new Error("Invalid local release cohort.");

const cadence = ["resume", "read", "push", "pull", "read", "replay", "pull"];
const routes = ["resume", "read", "push", "pull", "replay"];
const duration = Object.fromEntries(routes.map((route) => [route, new Trend(`steady_${route}_ms`, true)]));
const errors = Object.fromEntries(routes.map((route) => [route, new Rate(`steady_${route}_error`)]));
const warmRequests = new Counter("warm_requests");
const steadyRequests = new Counter("steady_requests");
const attestations = new Counter("verified_change_records");
const idempotence = new Counter("verified_duplicate_receipts");

export const options = {
  scenarios: { local: { executor: "constant-vus", vus: userCount, duration: "150s", gracefulStop: "8s" } },
  setupTimeout: "3m",
  summaryTrendStats: ["count", "min", "avg", "med", "p(50)", "p(95)", "max"],
  thresholds: {
    checks: ["rate==1"],
    ...Object.fromEntries(routes.map((route) => [`steady_${route}_error`, ["rate==0"]])),
  },
};

function request(owner, path, body) {
  const headers = {
    Cookie: owner.cookie,
    "X-Relaydesk-Device-Id": owner.deviceId,
    ...(body && { Origin: origin, "Content-Type": "application/json", "X-CSRF-Token": owner.csrf }),
  };
  const params = { headers, redirects: 0, timeout: "5s", tags: { name: path.replace(/[0-9a-f-]{36}/gu, ":id").split("?")[0] } };
  return body ? http.post(endpoint + path, body, params) : http.get(endpoint + path, params);
}

function projection(response, owner, workspaceId) {
  if (response.status !== 200) throw new Error(`Workspace endpoint returned ${response.status}`);
  const raw = response.json().data;
  const data = raw.canonical ?? raw;
  if (data.workspace.id !== workspaceId || data.entities.filter((row) => row.entityType === "chart").length !== 3 ||
      data.entities.find((row) => row.entityType === "document")?.state.body.length !== 16_384 ||
      (raw.manifest && raw.manifest.workspaceId !== workspaceId) || !owner.workspaces.includes(workspaceId)) {
    throw new Error("Fixture projection did not match its owner or required shape.");
  }
  return data;
}

export function setup() {
  return fixtures.slice(0, userCount).map((owner) => {
    const workspaces = owner.workspaces.map((workspaceId) => {
      const data = projection(request(owner, `/workspaces/${workspaceId}`), owner, workspaceId);
      const scenario = data.entities.find((row) => row.entityType === "scenario");
      return { id: workspaceId, revision: data.workspace.revision, scenario };
    });
    let cursor;
    let sequence = 0;
    let replayGrant;
    for (let page = 0; page < 20; page += 1) {
      const response = request(owner, cursor ? `/sync/pull?cursor=${encodeURIComponent(cursor)}` : "/sync/pull");
      if (response.status !== 200) throw new Error(`Fixture pull returned ${response.status}`);
      const delta = response.json().data;
      for (const change of delta.changes) {
        if (Number(change.sequence) !== sequence + 1) throw new Error("Seed stream is not contiguous.");
        sequence += 1;
      }
      cursor = delta.nextCursor;
      replayGrant = delta.replayGrant;
      if (!delta.hasMore) return { owner, workspaces, cursor, sequence, replayGrant };
    }
    throw new Error("Setup exceeded the local fixture page bound.");
  });
}

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered(value[key])]));
  }
  return value;
}

function same(a, b) {
  return JSON.stringify(ordered(a)) === JSON.stringify(ordered(b));
}

function mutationId(vu, iteration) {
  return `${runId.slice(0, 8)}-${runId.slice(8, 12)}-4${runId.slice(12)}-8000-${(vu * 100_000 + iteration).toString(16).padStart(12, "0")}`;
}

let state;
export default function (cohort) {
  const index = exec.vu.idInTest - 1;
  const iteration = exec.scenario.iterationInInstance;
  if (!state) {
    const fixture = cohort[index];
    if (!fixture) throw new Error("No isolated owner mapped to this VU");
    state = { ...fixture, outstanding: {}, writes: 0, step: 0 };
  }
  const now = Date.now();
  const phase = now - exec.scenario.startTime >= 30_000 ? "steady" : "warm";
  const route = cadence[state.step];
  const selected = state.workspaces[state.writes % 3];
  let response;
  let problem;
  try {
    switch (route) {
      case "resume":
        response = request(state.owner, `/workspaces/${selected.id}/resume`);
        projection(response, state.owner, selected.id);
        break;
      case "read":
        response = request(state.owner, `/workspaces/${selected.id}`);
        projection(response, state.owner, selected.id);
        break;
      case "push": {
        const { scenario } = selected;
        const body = JSON.stringify({
          deviceId: state.owner.deviceId, replayGrant: state.replayGrant, mutations: [{
            workspaceId: selected.id, entityId: scenario.entityId, entityType: "scenario",
            mutationId: mutationId(exec.vu.idInTest, iteration), operation: "patch",
            baseRevision: scenario.revision, baseWorkspaceRevision: selected.revision, baseValue: scenario.state,
            payload: { assumptions: `Local performance intent ${iteration}` },
          }],
        });
        response = request(state.owner, "/sync/push", body);
        const receipt = response.status === 200 && response.json().data.results[0];
        const result = receipt?.result;
        const canonical = result?.acknowledgedEntity ?? result?.changes?.find(({ entityId }) => entityId === scenario.entityId)?.projection;
        if (result?.outcome !== "applied" || receipt.mutationId !== JSON.parse(body).mutations[0].mutationId ||
            Number(result.revision) !== Number(scenario.revision) + 1 || canonical?.entityId !== scenario.entityId) {
          throw new Error("Patch did not produce the expected committed receipt.");
        }
        selected.scenario = canonical;
        for (const change of result.changes) {
          if (Number(change.sequence) <= state.sequence || state.outstanding[change.sequence]) throw new Error("Repeated push sequence.");
          state.outstanding[change.sequence] = change;
        }
        state.replay = { body, receipt };
        state.writes += 1;
        break;
      }
      case "replay": {
        if (!state.replay) throw new Error("No sealed mutation to replay.");
        response = request(state.owner, "/sync/push", state.replay.body);
        const duplicate = response.status === 200 && response.json().data.results[0];
        if (duplicate?.mutationId !== state.replay.receipt.mutationId || duplicate.result.outcome !== "duplicate" ||
            !same(duplicate.result.original, state.replay.receipt.result)) {
          throw new Error("Replay did not return the exact original receipt.");
        }
        idempotence.add(1, { phase });
        break;
      }
      case "pull": {
        response = request(state.owner, `/sync/pull?cursor=${encodeURIComponent(state.cursor)}`);
        if (response.status !== 200) throw new Error("Cursor read failed.");
        const delta = response.json().data;
        for (const change of delta.changes) {
          if (Number(change.sequence) !== state.sequence + 1 || !same(state.outstanding[change.sequence], change)) {
            throw new Error("Pull order or canonical projection did not match the committed receipt.");
          }
          state.sequence += 1;
          delete state.outstanding[change.sequence];
          attestations.add(1, { phase });
        }
        if (!delta.hasMore && Object.keys(state.outstanding).length !== 0) {
          throw new Error("Committed effects are missing from the pull.");
        }
        state.cursor = delta.nextCursor;
        state.replayGrant = delta.replayGrant;
        break;
      }
    }
  } catch (error) {
    problem = error.message;
  }

  check(problem, { [`${route} response and invariants`]: (value) => value === undefined });
  if (phase === "steady") {
    steadyRequests.add(1, { route });
    if (response) duration[route].add(response.timings.duration);
    errors[route].add(Boolean(problem));
  } else {
    warmRequests.add(1, { route });
  }
  if (problem) exec.test.abort(`Local load verification failed for ${route} (HTTP ${response?.status ?? "unavailable"}): ${problem}`);

  state.step = (state.step + 1) % cadence.length;
  sleep(Math.max(0, 1.1 - (Date.now() - now) / 1_000));
}

export function handleSummary(data) {
  return { stdout: JSON.stringify({ ...data, workload: { vus: userCount, warmSeconds: 30, steadySeconds: 120, cadence,
    workspaceCountPerOwner: 3, chartCountPerWorkspace: 3, draftBytesPerWorkspace: 16_384, iterationSeconds: 1.1 } }, null, 2) + "\n" };
}
