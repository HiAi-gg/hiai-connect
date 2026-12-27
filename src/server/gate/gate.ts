import { openPostgres } from "../../db/postgres.js";
import {
  type Access,
  type ActionRequest,
  type BeginResult,
  ConnectError,
  canonicalJson,
  Engine,
  type Facts,
  type HistoryEvent,
  sha256,
} from "../../index.js";
import type { VerifiedActor } from "../auth/jwt.js";
import { insertAudit } from "../db/repo.js";
import type { AppDeps } from "../deps.js";
import { HttpError } from "../errors.js";
import type { RequestIds } from "../http/body.js";
import { executeOperation } from "../operations/execute.js";
import { operationAccess } from "./actions.js";
import { daysAgo, iso } from "./overview.js";

/** Connect runs one production environment. A caller cannot name another one. */
export const ENVIRONMENT = "production";
const NAME = /^[A-Za-z0-9._:@/+-]{1,200}$/;

export function engineOf(deps: AppDeps): Engine {
  return new Engine(openPostgres(deps.database.sql), { now: deps.now });
}

/** Turns errors of the shared core into the HTTP errors of this service. */
export async function core<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof ConnectError) {
      const detail = error.message === error.code ? undefined : error.message;
      throw new HttpError(error.status, error.code, detail);
    }
    throw error;
  }
}

export function actorName(actor: VerifiedActor): string {
  return actor.actorId ? `${actor.serviceId}:${actor.actorId}` : actor.serviceId;
}

export type OperationInput = {
  projectId: string;
  connectionId: string;
  operation: string;
  payload: Record<string, unknown>;
  subject?: string;
  batch?: string;
  idempotencyKey?: string;
};

function named(value: unknown): string | undefined {
  return typeof value === "string" && NAME.test(value) ? value : undefined;
}

export function requestOf(actor: VerifiedActor, input: OperationInput): ActionRequest {
  const { payload } = input;
  const resource =
    named(payload.expectedHostname) ??
    named(payload.customerId) ??
    named(payload.adAccountId) ??
    named(payload.propertyId);
  const account = named(payload.customerId) ?? named(payload.propertyId);
  const content = sha256(canonicalJson(payload));
  return {
    project: input.projectId,
    environment: ENVIRONMENT,
    actor: { id: actorName(actor), kind: "service" },
    action: input.operation,
    connectionId: input.connectionId,
    content,
    subject: input.subject ?? `input:${content}`,
    ...(resource ? { resource } : {}),
    ...(account ? { accountId: account } : {}),
    ...(input.batch ? { batch: input.batch } : {}),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
  };
}

export async function isEnforced(
  deps: AppDeps,
  projectId: string,
  connectionId: string,
  operation: string,
): Promise<boolean> {
  const rows = await deps.database.sql`
    SELECT 1 FROM gate_routes WHERE project_id = ${projectId}
      AND connection_id = ${connectionId} AND operation = ${operation}
  `;
  return rows.length > 0;
}

/**
 * Runs an operation. By default the existing checks decide and the policy result is only recorded.
 * After an owner switches a route, the policy can stop it too. It can never allow more.
 */
export async function runGated(
  deps: AppDeps,
  actor: VerifiedActor,
  input: OperationInput,
  ids: RequestIds,
  custom?: { access: Access; run: (deps: AppDeps) => Promise<unknown> },
): Promise<unknown> {
  const engine = engineOf(deps);
  const request = requestOf(actor, input);
  const access = custom?.access ?? operationAccess(input.operation);
  const allowed: Facts = { access, authority: { ok: true } };
  const enforced = await isEnforced(deps, input.projectId, input.connectionId, input.operation);
  const audit = (action: string, classification: string) =>
    insertAudit(deps.database, {
      actorService: actor.serviceId,
      actorId: actor.actorId,
      projectId: input.projectId,
      connectionId: input.connectionId,
      action,
      classification,
      correlationId: ids.correlationId,
    });

  let executionId: string | null = null;
  if (enforced && access === "read") {
    const decision = await core(engine.check(request, allowed, "enforce"));
    if (decision.effect !== "allow") {
      await audit("operation.denied", `${input.operation}:${decision.code}`);
      throw new HttpError(403, "policy_denied", decision.explanation);
    }
  } else if (enforced) {
    const begun = await core(engine.begin(request, allowed));
    if (begun.status === "done") return begun.execution.receipt;
    if (begun.status !== "permitted") {
      await audit("operation.denied", `${input.operation}:${begun.status}`);
      throw blocked(begun);
    }
    executionId = begun.execution.id;
  }

  // Before the first provider call a failure is certain. After it, a write may have happened.
  let dispatched = false;
  const watched: AppDeps = {
    ...deps,
    fetchImpl: (...args) => {
      dispatched = true;
      return deps.fetchImpl(...args);
    },
  };
  let observed = "executed";
  let authority: Facts["authority"] = { ok: true };
  try {
    const result = await (custom ? custom.run(watched) : executeOperation(watched, actor, input));
    if (executionId) {
      await engine.complete(executionId, { state: "succeeded", receipt: receiptOf(result) });
    }
    await audit("operation.execute", input.operation);
    return result;
  } catch (error) {
    const code = error instanceof HttpError ? error.code : "internal_error";
    const refused = !dispatched && error instanceof HttpError && error.status < 500;
    observed = refused ? "denied" : "failed";
    if (refused) authority = { ok: false, code, explanation: "Existing checks refused this" };
    if (executionId) {
      await engine.complete(executionId, {
        state: dispatched ? "unknown" : "failed",
        errorCode: code,
      });
    }
    await audit(`operation.${observed}`, `${input.operation}:${code}`);
    throw error;
  } finally {
    if (!enforced) {
      // Comparison must never break a working operation.
      await engine.check(request, { access, authority }, "shadow", observed).catch((error) => {
        deps.log({
          level: "error",
          code: "shadow_check_failed",
          classification: error instanceof ConnectError ? error.code : "internal_error",
          status: 500,
          requestId: ids.requestId,
          correlationId: ids.correlationId,
        });
      });
    }
  }
}

function receiptOf(result: unknown): unknown {
  const text = canonicalJson(result);
  return text.length <= 8000 ? result : { digest: sha256(text) };
}

function blocked(result: Exclude<BeginResult, { status: "permitted" | "done" }>): HttpError {
  switch (result.status) {
    case "waiting":
      return new HttpError(409, "approval_required", result.approval.id);
    case "denied":
      return new HttpError(403, "policy_denied", result.decision.explanation);
    case "in_progress":
      return new HttpError(409, "operation_in_progress", result.execution.id);
    case "reconcile":
      return new HttpError(409, "reconcile_required", result.execution.id);
  }
}

/** Past operations of this service as input for a policy simulation. */
export async function auditHistory(
  deps: AppDeps,
  projectId: string | null,
  days: number,
): Promise<HistoryEvent[]> {
  const rows = await deps.database.sql<
    {
      actor_service: string;
      actor_id: string | null;
      project_id: string;
      connection_id: string;
      classification: string;
      created_at: Date | string;
    }[]
  >`
    SELECT actor_service, actor_id, project_id, connection_id, classification, created_at
    FROM audit_events
    WHERE action = 'operation.execute' AND created_at >= ${daysAgo(deps, days)}::timestamptz
      AND actor_service IS NOT NULL AND project_id IS NOT NULL
      AND connection_id IS NOT NULL AND classification IS NOT NULL
      AND (${projectId}::text IS NULL OR project_id = ${projectId})
    ORDER BY created_at DESC LIMIT 20000
  `;
  return rows.map((row) => ({
    at: iso(row.created_at),
    asked: false,
    executed: true,
    facts: { access: operationAccess(row.classification), authority: { ok: true } },
    request: {
      project: row.project_id,
      environment: ENVIRONMENT,
      actor: {
        id: row.actor_id ? `${row.actor_service}:${row.actor_id}` : row.actor_service,
        kind: "service",
      },
      action: row.classification,
      connectionId: row.connection_id,
    },
  }));
}
