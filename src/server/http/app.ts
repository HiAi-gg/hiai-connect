import { Elysia } from "elysia";

import { type VerifiedActor, verifyServiceJwt } from "../auth/jwt.js";
import {
  createConnection,
  getConnection,
  listProjectConnections,
  reconnectConnection,
  revokeConnection,
} from "../connections/service.js";
import {
  deleteGrantAuthorized,
  insertAudit,
  insertGrant,
  insertGrantAuthorized,
  insertProject,
  listProjects,
  requireActorProject,
  requireScope,
  toPublicProject,
  updateGrantAuthorized,
} from "../db/repo.js";
import type { AppDeps } from "../deps.js";
import { HttpError } from "../errors.js";
import { runGated } from "../gate/gate.js";
import { gateRoutes } from "../gate/routes.js";
import { finishOAuth, importPendingOAuthState, startOAuth } from "../oauth/flow.js";
import { forwardRequest } from "../operations/forward.js";
import { isKnownScope, isServiceId } from "../providers/catalog.js";
import { executableOperations, pendingOperations } from "../providers/registry.js";
import { evaluateReadiness } from "../readiness.js";
import { refreshConnection } from "../refresh/refresh.js";
import {
  optionalString,
  type RequestIds,
  readBearer,
  readObject,
  rejectUnknown,
  requestIds,
  requireString,
} from "./body.js";

type StatusSetter = { status?: number | string };

export function createApp(deps: AppDeps) {
  return new Elysia()
    .use(
      gateRoutes(
        deps,
        (set, request, handler) => adapt(deps, set, request, handler),
        (request) => actorOf(deps, request),
      ),
    )
    .get("/health", () => ({ status: "ok" }))
    .get("/ready", async ({ set }) =>
      adapt(deps, set, new Request("http://localhost/ready"), () => evaluateReadiness(deps)),
    )
    .get("/version", () => ({ service: "hiai-connect", sha: deps.config.buildSha }))
    .post("/api/v1/projects", ({ request, set }) =>
      adapt(deps, set, request, async (ids) =>
        createProject(
          deps,
          await actorOf(deps, request),
          await readObject(request),
          ids.correlationId,
        ),
      ),
    )
    .get("/api/v1/projects", ({ request, set }) =>
      adapt(deps, set, request, async () => {
        const actor = await actorOf(deps, request);
        requireScope(actor.scopes, "projects.read");
        const rows = await listProjects(deps.database);
        const visible = [];
        for (const row of rows) {
          try {
            await requireActorProject(deps.database, actor, row.id);
            visible.push(toPublicProject(row));
          } catch (error) {
            if (!(error instanceof HttpError)) throw error;
          }
        }
        return { projects: visible };
      }),
    )
    .post("/api/v1/grants", ({ request, set }) =>
      adapt(deps, set, request, async (ids) =>
        createGrant(
          deps,
          await actorOf(deps, request),
          await readObject(request),
          ids.correlationId,
        ),
      ),
    )
    .put("/api/v1/grants", ({ request, set }) =>
      adapt(deps, set, request, async (ids) =>
        replaceGrant(
          deps,
          await actorOf(deps, request),
          await readObject(request),
          ids.correlationId,
        ),
      ),
    )
    .post("/api/v1/grants/revoke", ({ request, set }) =>
      adapt(deps, set, request, async (ids) =>
        revokeGrant(
          deps,
          await actorOf(deps, request),
          await readObject(request),
          ids.correlationId,
        ),
      ),
    )
    .get("/api/v1/connections", ({ request, set }) =>
      adapt(deps, set, request, async () => {
        const projectId = new URL(request.url).searchParams.get("projectId") ?? "";
        return {
          connections: await listProjectConnections(deps, await actorOf(deps, request), projectId),
        };
      }),
    )
    .post("/api/v1/connections", ({ request, set }) =>
      adapt(deps, set, request, async (ids) =>
        createConnection(
          deps,
          await actorOf(deps, request),
          await readObject(request),
          ids.correlationId,
        ),
      ),
    )
    .post("/api/v1/connections/oauth/start", ({ request, set }) =>
      adapt(deps, set, request, async (ids) =>
        startOAuth(
          deps,
          await actorOf(deps, request),
          await readObject(request),
          ids.correlationId,
        ),
      ),
    )
    .post("/api/v1/oauth/states/import", ({ request, set }) =>
      adapt(deps, set, request, async (ids) =>
        importPendingOAuthState(
          deps,
          await actorOf(deps, request),
          await readObject(request),
          ids.correlationId,
        ),
      ),
    )
    .get("/api/v1/connections/oauth/callback", ({ request, set }) =>
      callback(deps, request, set, null),
    )
    .get("/api/v1/oauth/:provider/callback", ({ request, set }) => {
      const provider = pathId(request, /^\/api\/v1\/oauth\/([^/]+)\/callback$/);
      return callback(deps, request, set, provider);
    })
    .get("/api/v1/connections/:id", ({ request, set }) =>
      adapt(deps, set, request, async () => {
        const id = pathId(request, /^\/api\/v1\/connections\/([^/]+)$/);
        return getConnection(deps, await actorOf(deps, request), id);
      }),
    )
    .post("/api/v1/connections/:id/reconnect", ({ request, set }) =>
      adapt(deps, set, request, async (ids) => {
        const id = pathId(request, /^\/api\/v1\/connections\/([^/]+)\/reconnect$/);
        return reconnectConnection(
          deps,
          await actorOf(deps, request),
          id,
          await readObject(request),
          ids.correlationId,
        );
      }),
    )
    .post("/api/v1/connections/:id/revoke", ({ request, set }) =>
      adapt(deps, set, request, async (ids) => {
        const id = pathId(request, /^\/api\/v1\/connections\/([^/]+)\/revoke$/);
        return revokeConnection(deps, await actorOf(deps, request), id, ids.correlationId);
      }),
    )
    .post("/api/v1/connections/:id/forward", async ({ request, set }) => {
      const ids = requestIds(request);
      try {
        const id = pathId(request, /^\/api\/v1\/connections\/([^/]+)\/forward$/);
        return await forwardRequest(deps, await actorOf(deps, request), id, request, ids);
      } catch (error) {
        return fail(deps, set, error, ids);
      }
    })
    .post("/api/v1/connections/:id/refresh", ({ request, set }) =>
      adapt(deps, set, request, async () => {
        const actor = await actorOf(deps, request);
        const id = pathId(request, /^\/api\/v1\/connections\/([^/]+)\/refresh$/);
        const connection = await getConnection(deps, actor, id);
        const access = await requireActorProject(deps.database, actor, connection.projectId);
        requireScope(access.scopes, "connections.write");
        return refreshConnection(deps, id, { force: true, actor });
      }),
    )
    .get("/api/v1/operations", ({ request, set }) =>
      adapt(deps, set, request, async () => {
        await actorOf(deps, request);
        return {
          executable: executableOperations(),
          pending: pendingOperations(),
          reference: [],
          ...deps.config.catalogExtra,
        };
      }),
    )
    .post("/api/v1/operations", ({ request, set }) =>
      adapt(deps, set, request, async (ids) =>
        runOperation(deps, await actorOf(deps, request, true), await readObject(request), ids),
      ),
    );
}

async function createProject(
  deps: AppDeps,
  actor: VerifiedActor,
  body: Record<string, unknown>,
  correlationId: string,
) {
  rejectUnknown(body, [
    "sourceTenant",
    "displayName",
    "sourceService",
    "sourceProjectId",
    "grantScopes",
  ]);
  requireScope(actor.scopes, "projects.write");
  const sourceTenant = requireString(body, "sourceTenant", 200);
  const displayName = requireString(body, "displayName", 200);
  const requestedService =
    typeof body.sourceService === "string" ? body.sourceService : actor.serviceId;
  if (!isServiceId(requestedService)) throw new HttpError(400, "invalid_payload");
  if (actor.serviceId !== deps.config.roles.manage && requestedService !== actor.serviceId) {
    throw new HttpError(403, "source_service_mismatch");
  }
  const grantScopes = Array.isArray(body.grantScopes) ? body.grantScopes : actor.scopes;
  if (grantScopes.some((scope) => typeof scope !== "string" || !isKnownScope(scope))) {
    throw new HttpError(400, "invalid_payload");
  }
  const scopes = (grantScopes as string[]).filter((scope) => actor.scopes.includes(scope));
  if (scopes.length === 0) throw new HttpError(403, "insufficient_scope");
  const sourceProjectId = optionalString(body, "sourceProjectId", 200);
  const project = await insertProject(deps.database, {
    sourceService: requestedService,
    sourceTenant,
    ...(sourceProjectId ? { sourceProjectId } : {}),
    displayName,
  });
  await insertGrant(deps.database, { serviceId: actor.serviceId, projectId: project.id, scopes });
  await insertAudit(deps.database, {
    actorService: actor.serviceId,
    actorId: actor.actorId,
    projectId: project.id,
    connectionId: null,
    action: "project.create",
    correlationId,
  });
  return toPublicProject(project);
}

async function createGrant(
  deps: AppDeps,
  actor: VerifiedActor,
  body: Record<string, unknown>,
  correlationId: string,
) {
  const parsed = await readGrantBody(deps, actor, body);
  const { serviceId, projectId, scopes } = parsed;
  const grant = await insertGrantAuthorized(deps.database, actor, {
    serviceId,
    projectId,
    scopes,
  });
  await insertAudit(deps.database, {
    actorService: actor.serviceId,
    actorId: actor.actorId,
    projectId,
    connectionId: null,
    action: "grant.create",
    correlationId,
  });
  return {
    id: grant.id,
    serviceId: grant.serviceId,
    projectId: grant.projectId,
    scopes: grant.scopes,
  };
}

async function replaceGrant(
  deps: AppDeps,
  actor: VerifiedActor,
  body: Record<string, unknown>,
  correlationId: string,
) {
  const parsed = await readGrantBody(deps, actor, body);
  const grant = await updateGrantAuthorized(deps.database, actor, parsed);
  await insertAudit(deps.database, {
    actorService: actor.serviceId,
    actorId: actor.actorId,
    projectId: parsed.projectId,
    connectionId: null,
    action: "grant.update",
    correlationId,
  });
  return {
    id: grant.id,
    serviceId: grant.serviceId,
    projectId: grant.projectId,
    scopes: grant.scopes,
  };
}

async function revokeGrant(
  deps: AppDeps,
  actor: VerifiedActor,
  body: Record<string, unknown>,
  correlationId: string,
) {
  rejectUnknown(body, ["projectId", "serviceId"]);
  requireScope(actor.scopes, "projects.write");
  if (actor.serviceId !== deps.config.roles.manage) throw new HttpError(403, "insufficient_scope");
  const projectId = requireString(body, "projectId", 80);
  const serviceId = requireString(body, "serviceId", 32);
  if (!isServiceId(serviceId)) throw new HttpError(400, "invalid_payload");
  const access = await requireActorProject(deps.database, actor, projectId);
  requireScope(access.scopes, "projects.write");
  const grant = await deleteGrantAuthorized(deps.database, actor, serviceId, projectId);
  await insertAudit(deps.database, {
    actorService: actor.serviceId,
    actorId: actor.actorId,
    projectId,
    connectionId: null,
    action: "grant.revoke",
    correlationId,
  });
  return {
    id: grant.id,
    serviceId: grant.serviceId,
    projectId: grant.projectId,
    scopes: grant.scopes,
    status: "revoked",
  };
}

async function readGrantBody(
  deps: AppDeps,
  actor: VerifiedActor,
  body: Record<string, unknown>,
): Promise<{ serviceId: string; projectId: string; scopes: string[] }> {
  rejectUnknown(body, ["projectId", "serviceId", "scopes"]);
  requireScope(actor.scopes, "projects.write");
  if (actor.serviceId !== deps.config.roles.manage) throw new HttpError(403, "insufficient_scope");
  const projectId = requireString(body, "projectId", 80);
  const serviceId = requireString(body, "serviceId", 32);
  if (!isServiceId(serviceId)) throw new HttpError(400, "invalid_payload");
  const access = await requireActorProject(deps.database, actor, projectId);
  requireScope(access.scopes, "projects.write");
  const trust = deps.config.trust.find((entry) => entry.serviceId === serviceId);
  if (!trust) throw new HttpError(400, "unknown_caller");
  if (!Array.isArray(body.scopes) || body.scopes.some((scope) => typeof scope !== "string")) {
    throw new HttpError(400, "invalid_payload");
  }
  const scopes = body.scopes as string[];
  if (scopes.some((scope) => !trust.scopes.includes(scope) || !isKnownScope(scope))) {
    throw new HttpError(403, "scope_exceeds_trust");
  }
  return { serviceId, projectId, scopes };
}

async function runOperation(
  deps: AppDeps,
  actor: VerifiedActor,
  body: Record<string, unknown>,
  ids: RequestIds,
) {
  if (actor.reportOnly) {
    if (body.operation !== "ga4.run_report" && body.operation !== "search_console.query")
      throw new HttpError(403, "insufficient_scope");
    rejectUnknown(body, ["projectId", "connectionId", "operation", "payload"]);
  }
  rejectUnknown(body, [
    "projectId",
    "connectionId",
    "operation",
    "payload",
    "subject",
    "batch",
    "idempotencyKey",
  ]);
  const projectId = requireString(body, "projectId", 80);
  const connectionId = requireString(body, "connectionId", 80);
  const operation = requireString(body, "operation", 120);
  const payload = body.payload ?? {};
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new HttpError(400, "invalid_payload");
  }
  const subject = optionalString(body, "subject");
  const batch = optionalString(body, "batch");
  const idempotencyKey = optionalString(body, "idempotencyKey");
  return runGated(
    deps,
    actor,
    {
      projectId,
      connectionId,
      operation,
      payload: payload as Record<string, unknown>,
      ...(subject ? { subject } : {}),
      ...(batch ? { batch } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    },
    ids,
  );
}

async function callback(
  deps: AppDeps,
  request: Request,
  set: StatusSetter,
  provider: string | null,
) {
  const ids = requestIds(request);
  try {
    return await finishOAuth(deps, new URL(request.url), provider);
  } catch (error) {
    return fail(deps, set, error, ids);
  }
}

async function actorOf(
  deps: AppDeps,
  request: Request,
  operations = false,
): Promise<VerifiedActor> {
  const actor = verifyServiceJwt(
    readBearer(request),
    deps.config,
    Math.floor(deps.now().getTime() / 1000),
  );
  if (actor.reportOnly && !operations) throw new HttpError(403, "insufficient_scope");
  return actor;
}

async function adapt(
  deps: AppDeps,
  set: StatusSetter,
  request: Request,
  handler: (ids: RequestIds) => Promise<unknown>,
) {
  const ids = requestIds(request);
  try {
    const data = await handler(ids);
    return { ok: true, data, requestId: ids.requestId, correlationId: ids.correlationId };
  } catch (error) {
    return fail(deps, set, error, ids);
  }
}

function fail(deps: AppDeps, set: StatusSetter, error: unknown, ids: RequestIds) {
  const http = error instanceof HttpError ? error : new HttpError(500, "internal_error");
  deps.log({
    level: http.status >= 500 ? "error" : "warn",
    code: http.code,
    classification: http.classification ?? null,
    status: http.status,
    requestId: ids.requestId,
    correlationId: ids.correlationId,
  });
  set.status = http.status;
  return {
    ok: false as const,
    error: {
      code: http.code,
      ...(http.classification ? { classification: http.classification } : {}),
    },
    requestId: ids.requestId,
    correlationId: ids.correlationId,
  };
}

function pathId(request: Request, pattern: RegExp): string {
  const match = pattern.exec(new URL(request.url).pathname);
  const id = match?.[1];
  if (!id || id.length > 80) throw new HttpError(404, "not_found");
  return decodeURIComponent(id);
}
