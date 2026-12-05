import {
  actionStatusSchema,
  apiErrorSchema,
  boundedText,
  checkoutDatasetSchema,
  completeWorkspaceProjectionSchema,
  conflictDetailSchema,
  conflictListSchema,
  conflictResolutionAckSchema,
  expectedOwnerHeader,
  expectedSessionHeader,
  pullResponseSchema,
  pushResponseSchema,
  rebootstrapResponseSchema,
  reviewerCommandAckSchema,
  type ReviewerCommand,
  reviewerListSchema,
  reviewerWorkspaceSchema,
  resumeResponseSchema,
  requestIdSchema,
  successResponseSchema,
  syncDeviceIdHeader,
  submittedReportSchema,
  uuidSchema,
  workspaceInfoSchema,
  workspaceEnrichmentSchema,
  workspaceListSchema,
} from "@relaydesk/contracts";

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly uncertain = false,
    readonly retryAfterMs?: number,
  ) {
    super("RelayDesk could not complete the API request.");
  }
}

function fields(body: unknown, keys: readonly string[]) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Invalid API response.");
  }
  const record = body as Record<string, unknown>;
  if (Object.keys(record).length !== keys.length || keys.some((key) => !Object.hasOwn(record, key))) {
    throw new Error("Invalid API response.");
  }
  return record;
}

function envelope(body: unknown) {
  const { data, meta } = fields(body, ["data", "meta"]);
  requestIdSchema.parse(fields(meta, ["requestId"]).requestId);
  return data;
}

function csrfToken(body: unknown): string {
  const { csrfToken: token } = fields(envelope(body), ["csrfToken"]);
  return boundedText(512, 1).parse(token);
}

function sessionUser(body: unknown) {
  const { user } = fields(envelope(body), ["user"]);
  const { id, email } = fields(user, ["id", "email"]);
  return { id: uuidSchema.parse(id), email: boundedText(320, 1).parse(email) };
}

function verifiedSession(body: unknown) {
  const { user, sessionInstance } = fields(envelope(body), ["user", "sessionInstance"]);
  const { id, email } = fields(user, ["id", "email"]);
  return {
    id: uuidSchema.parse(id),
    email: boundedText(320, 1).parse(email),
    sessionInstance: uuidSchema.parse(sessionInstance),
  };
}

export interface ExpectedSession {
  ownerId: string;
  sessionInstance: string;
}

function retryDelay(response: Response): number | undefined {
  const header = response.headers.get("retry-after")?.trim();
  if (!header) return undefined;
  const delay = /^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
  return Number.isSafeInteger(delay) && delay <= Number.MAX_SAFE_INTEGER - Date.now() ? Math.max(0, delay) : undefined;
}

async function send<T>(
  path: string,
  signal: AbortSignal,
  decode: (body: unknown) => T,
  write?: { serializedBody: string; csrf: string },
  expected?: ExpectedSession,
  headers?: Record<string, string>,
): Promise<T> {
  let response: Response;
  const identityHeaders = expected === undefined ? {} : {
    [expectedOwnerHeader]: expected.ownerId,
    [expectedSessionHeader]: expected.sessionInstance,
  };
  try {
    response = await fetch(`/api/v1${path}`, {
      signal,
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      ...(write ? {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-CSRF-Token": write.csrf,
          ...headers,
          ...identityHeaders,
        },
        body: write.serializedBody,
      } : { headers: {
        Accept: "application/json",
        ...headers,
        ...identityHeaders,
      } }),
    });
  } catch {
    throw new ApiRequestError(0, undefined, write !== undefined);
  }

  if (!response.ok) {
    const details: unknown = await response.json().catch(() => undefined);
    const parsed = apiErrorSchema.safeParse(details);
    throw new ApiRequestError(
      response.status,
      parsed.success ? parsed.data.error.code : undefined,
      write !== undefined && response.status >= 500,
      retryDelay(response) ?? (
        parsed.success && parsed.data.error.details?.retryAfterSeconds !== undefined
          ? parsed.data.error.details.retryAfterSeconds * 1_000 : undefined
      ),
    );
  }

  try {
    return decode(response.status === 204 ? undefined : await response.json());
  } catch {
    throw new ApiRequestError(response.status, undefined, write !== undefined);
  }
}

async function post<T>(
  path: string,
  body: unknown,
  signal: AbortSignal,
  decode: (response: unknown) => T,
  expected?: ExpectedSession,
): Promise<T> {
  const csrf = await send("/auth/csrf", signal, csrfToken, undefined, expected);
  return send(path, signal, decode, { csrf, serializedBody: JSON.stringify(body) }, expected);
}

const workspaceProjectionResponse = successResponseSchema(completeWorkspaceProjectionSchema);
const snapshotResponse = successResponseSchema(rebootstrapResponseSchema);
const conflictListResponse = successResponseSchema(conflictListSchema);
const conflictDetailResponse = successResponseSchema(conflictDetailSchema);
const resolutionResponse = successResponseSchema(conflictResolutionAckSchema);
const projection = (body: unknown) => workspaceProjectionResponse.parse(body).data;
const pullResponse = successResponseSchema(pullResponseSchema);
const pushResponse = successResponseSchema(pushResponseSchema);

export const relayApi = {
  dataset: (version: number, signal: AbortSignal) => send(`/datasets/${version}`, signal, (body) => (
    checkoutDatasetSchema.parse(fields(envelope(body), ["dataset"]).dataset)
  )),
  session: (signal: AbortSignal, expected?: ExpectedSession) =>
    send("/auth/me", signal, verifiedSession, undefined, expected),
  syncPull(
    { deviceId, cursor, limit }: { deviceId: string; cursor: string | null; limit: number },
    signal: AbortSignal,
    expected: ExpectedSession,
  ) {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor !== null) query.set("cursor", cursor);
    return send(`/sync/pull?${query}`, signal, (body) => pullResponse.parse(body).data, undefined, expected, {
      [syncDeviceIdHeader]: deviceId,
    });
  },
  async syncPush(
    serializedBody: string,
    signal: AbortSignal,
    expected: ExpectedSession,
    assertCurrent: () => Promise<void>,
  ) {
    const csrf = await send("/auth/csrf", signal, csrfToken, undefined, expected);
    await assertCurrent();
    return send("/sync/push", signal, (body) => pushResponse.parse(body).data, { csrf, serializedBody }, expected);
  },
  async syncRebootstrap(deviceId: string, signal: AbortSignal, expected: ExpectedSession, beforeSend: () => Promise<void>) {
    const csrf = await send("/auth/csrf", signal, csrfToken, undefined, expected);
    await beforeSend();
    return send("/sync/rebootstrap", signal, (body) => snapshotResponse.parse(body).data,
      { csrf, serializedBody: JSON.stringify({ deviceId }) }, expected);
  },
  conflicts(cursor: string | null, signal: AbortSignal, expected: ExpectedSession) {
    const query = new URLSearchParams({ limit: "30" });
    if (cursor) query.set("cursor", cursor);
    return send(`/sync/conflicts?${query}`, signal, (body) => conflictListResponse.parse(body).data, undefined, expected);
  },
  conflict(id: string, signal: AbortSignal, expected: ExpectedSession) {
    return send(`/sync/conflicts/${uuidSchema.parse(id)}`, signal, (body) => conflictDetailResponse.parse(body).data, undefined, expected);
  },
  async resolveConflict(id: string, serializedBody: string, signal: AbortSignal, expected: ExpectedSession, beforeSend: () => Promise<void>) {
    const csrf = await send("/auth/csrf", signal, csrfToken, undefined, expected);
    await beforeSend();
    return send(`/sync/conflicts/${uuidSchema.parse(id)}/resolve`, signal,
      (body) => resolutionResponse.parse(body).data, { csrf, serializedBody }, expected);
  },
  authenticate(
    mode: "login" | "register",
    credentials: { email: string; password: string },
    signal: AbortSignal,
  ) {
    return post(`/auth/${mode}`, credentials, signal, sessionUser);
  },
  logout(signal: AbortSignal, expected?: ExpectedSession) {
    return post("/auth/logout", {}, signal, (body) => {
      if (body !== undefined) throw new Error("Invalid sign-out response.");
    }, expected);
  },
  workspaces(signal: AbortSignal, expected: ExpectedSession, after: string | null = null) {
    const query = after === null ? "" : `?after=${uuidSchema.parse(after)}`;
    return send(`/workspaces${query}`, signal, (body) => workspaceListSchema.parse(envelope(body)), undefined, expected);
  },
  reviewerWorkspace: (id: string, signal: AbortSignal, expected: ExpectedSession) =>
    send(`/workspaces/${uuidSchema.parse(id)}/review`, signal, (body) => reviewerWorkspaceSchema.parse(envelope(body)), undefined, expected),
  reviewers(id: string, after: string | null, signal: AbortSignal, expected: ExpectedSession) {
    const query = after === null ? "" : `?after=${uuidSchema.parse(after)}`;
    return send(`/workspaces/${uuidSchema.parse(id)}/reviewers${query}`, signal, (body) => reviewerListSchema.parse(envelope(body)), undefined, expected);
  },
  changeReviewer: (id: string, body: ReviewerCommand, signal: AbortSignal, expected: ExpectedSession) =>
    post(`/workspaces/${uuidSchema.parse(id)}/reviewers`, body, signal, (response) => reviewerCommandAckSchema.parse(envelope(response)), expected),
  workspace: (id: string, signal: AbortSignal, expected?: ExpectedSession) =>
    send(`/workspaces/${uuidSchema.parse(id)}`, signal, projection, undefined, expected),
  resume: (id: string, signal: AbortSignal, expected: ExpectedSession) =>
    send(`/workspaces/${uuidSchema.parse(id)}/resume`, signal, (body) => resumeResponseSchema.parse(envelope(body)), undefined, expected),
  enrichment: (id: string, signal: AbortSignal, expected: ExpectedSession) =>
    send(`/workspaces/${uuidSchema.parse(id)}/enrichment`, signal, (body) => workspaceEnrichmentSchema.parse(envelope(body)), undefined, expected),
  report: (id: string, signal: AbortSignal, expected: ExpectedSession) =>
    send(`/workspaces/${uuidSchema.parse(id)}/report`, signal, (body) => submittedReportSchema.parse(envelope(body)), undefined, expected),
  actionStatus: (id: string, actionId: string, signal: AbortSignal, expected: ExpectedSession) =>
    send(`/workspaces/${uuidSchema.parse(id)}/actions/${uuidSchema.parse(actionId)}`, signal, (body) => actionStatusSchema.parse(envelope(body)), undefined, expected),
  async submit(id: string, serializedBody: string, signal: AbortSignal, expected: ExpectedSession, beforeSend: () => Promise<void>) {
    const csrf = await send("/auth/csrf", signal, csrfToken, undefined, expected);
    await beforeSend();
    signal.throwIfAborted();
    return send(`/workspaces/${uuidSchema.parse(id)}/submit`, signal, (body) => actionStatusSchema.parse(envelope(body)), { csrf, serializedBody }, expected);
  },
  createWorkspace(
    body: { mutationId: string; datasetVersion: 1; name: string; objective: string; rationale: string },
    signal: AbortSignal,
  ) {
    return post("/workspaces", body, signal, projection);
  },
  changeWorkspaceStatus(
    id: string,
    operation: "archive" | "restore",
    body: { mutationId: string; baseRevision: string; confirmed: true },
    signal: AbortSignal,
  ) {
    return post(`/workspaces/${uuidSchema.parse(id)}/${operation}`, body, signal, (response) => (
      workspaceInfoSchema.parse(fields(envelope(response), ["workspace"]).workspace)
    ));
  },
};
