import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const [endpoint, rawCount, source] = process.argv.slice(2);
const count = Number(rawCount);
const origin = "http://127.0.0.1:18121";
assert.ok([origin, "http://ingress:8080"].includes(endpoint));
assert.ok(Number.isInteger(count) && count >= 1 && count <= 40);
assert.match(source, /^(host|container)$/u);

const cohort = randomUUID();
const fixtures = [];
for (let index = 0; index < count; index += 1) {
  let cookie;
  let csrf;
  async function request(path, status, body, headers) {
    const response = await fetch(`${endpoint}/api/v1${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(cookie && { cookie }),
        ...(body !== undefined && { "content-type": "application/json", origin, "x-csrf-token": csrf }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    const payload = await response.json();
    assert.equal(response.status, status, `${path}: ${payload.error?.code ?? response.status}`);
    return { data: payload.data, cookies: response.headers.getSetCookie() };
  }

  const challenge = await request("/auth/csrf", 200);
  cookie = challenge.cookies[0].split(";")[0];
  csrf = challenge.data.csrfToken;
  const registered = await request("/auth/register", 201, {
    email: `release-load-${source}-${index}-${cohort}@example.invalid`,
    password: randomUUID(),
  });
  cookie = registered.cookies[0].split(";")[0];
  csrf = (await request("/auth/csrf", 200)).data.csrfToken;
  const workspaces = [];
  const initialDocuments = [];
  for (let number = 1; number <= 3; number += 1) {
    const { data } = await request("/workspaces", 201, {
      mutationId: randomUUID(), datasetVersion: 1, name: `Release workload workspace ${number}`,
      objective: "Measure local continuity on a synthetic checkout investigation.", rationale: "",
    });
    assert.equal(data.entities.filter(({ entityType }) => entityType === "chart").length, 3);
    const document = data.entities.find(({ entityType }) => entityType === "document");
    assert.ok(document);
    const prefix = `Synthetic fixture ${number}: `;
    const body = prefix + "x".repeat(16_384 - Buffer.byteLength(prefix));
    initialDocuments.push({
      workspaceId: data.workspace.id, entityId: document.entityId, entityType: "document",
      mutationId: randomUUID(), operation: "patch", baseRevision: document.revision,
      baseWorkspaceRevision: data.workspace.revision, baseValue: document.state, payload: { body },
    });
    workspaces.push(data.workspace.id);
  }
  const deviceId = randomUUID();
  const pullHeaders = { "x-relaydesk-device-id": deviceId };
  const { data: { replayGrant } } = await request("/sync/pull", 200, undefined, pullHeaders);
  const seeded = await request("/sync/push", 200, { deviceId, replayGrant, mutations: initialDocuments });
  for (const [offset, { mutationId, result }] of seeded.data.results.entries()) {
    assert.equal(mutationId, initialDocuments[offset].mutationId);
    assert.equal(result.outcome, "applied");
    const document = result.acknowledgedEntity ?? result.changes.find(({ entityType }) => entityType === "document")?.projection;
    assert.equal(Buffer.byteLength(document.state.body), 16_384);
  }
  assert.equal(seeded.data.results.length, 3);
  fixtures.push({ cookie, csrf, deviceId, workspaces });
  process.stderr.write(`Prepared ${source} owner ${index + 1}/${count}\n`);
}
// Contains synthetic session tokens. The runner redirects stdout to a private temporary file.
process.stdout.write(JSON.stringify(fixtures));
