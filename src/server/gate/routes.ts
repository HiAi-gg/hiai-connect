import { Elysia } from "elysia";
import {
  type ActionRequest,
  type ApprovalStatus,
  type BeginResult,
  describeRule,
  draftRules,
  type Execution,
  type Facts,
  simulate,
  validateRules,
} from "../../index.js";
import type { VerifiedActor } from "../auth/jwt.js";
import { findConnection, findProject, requireActorProject, requireScope } from "../db/repo.js";
import type { AppDeps } from "../deps.js";
import { HttpError } from "../errors.js";
import { readObject, rejectUnknown, requireString } from "../http/body.js";
import { BLOCKED_ACTIONS, RULE_WORDS, SERVICE_ACTIONS } from "./actions.js";
import { actorName, auditHistory, core, ENVIRONMENT, engineOf } from "./gate.js";
import { overview } from "./overview.js";
import { exactGroup, groupAccess } from "./service-actions.js";

type Status = { status?: number | string };
export type Adapt = (
  set: Status,
  request: Request,
  handler: () => Promise<unknown>,
) => Promise<unknown>;

const STATUSES = ["pending", "approved", "rejected", "revoked", "superseded", "used"];

/** Panel routes are for the managing service acting for a signed-in person. They cover every project. */
export function gateRoutes(
  deps: AppDeps,
  adapt: Adapt,
  actorOf: (request: Request) => Promise<VerifiedActor>,
) {
  const operator = async (request: Request, scope: string): Promise<string> => {
    const actor = await actorOf(request);
    if (actor.serviceId !== deps.config.roles.manage) {
      throw new HttpError(403, "insufficient_scope");
    }
    requireScope(actor.scopes, scope);
    if (!actor.actorId) throw new HttpError(403, "actor_required");
    return actorName(actor);
  };
  const projectOf = async (value: string): Promise<string> => {
    if (value !== "*" && !(await findProject(deps.database, value))) {
      throw new HttpError(404, "project_not_found");
    }
    return value;
  };
  const exact = (action: string) => exactGroup(deps.config.serviceActions, action) !== undefined;
  const query = (request: Request, key: string) => new URL(request.url).searchParams.get(key);

  return new Elysia()
    .get("/api/v1/control/overview", ({ request, set }) =>
      adapt(set, request, async () => {
        await operator(request, "control.read");
        return overview(deps);
      }),
    )
    .get("/api/v1/control/activity", ({ request, set }) =>
      adapt(set, request, async () => {
        await operator(request, "control.read");
        const project = query(request, "projectId");
        const events = await deps.database.sql`
          SELECT id, actor_service AS "service", actor_id AS "actorId", project_id AS "projectId",
            connection_id AS "connectionId", action, classification, created_at AS "at"
          FROM audit_events WHERE (${project}::text IS NULL OR project_id = ${project})
          ORDER BY created_at DESC, id LIMIT 200`;
        const scope = project ? { projects: [project] } : {};
        const [decisions, executions] = [
          await engineOf(deps).decisions({ ...scope, limit: 200 }),
          await engineOf(deps).executions({ ...scope, limit: 200 }),
        ];
        return { events, decisions, executions };
      }),
    )
    .get("/api/v1/control/comparison", ({ request, set }) =>
      adapt(set, request, async () => {
        await operator(request, "control.read");
        const rows = await deps.database.sql`
          SELECT project, connection_id AS "connectionId", action, observed, effect, code,
            count(*)::int AS "count", max(created_at) AS "lastAt"
          FROM gate_decisions WHERE mode = 'shadow'
          GROUP BY project, connection_id, action, observed, effect, code
          ORDER BY count(*) DESC LIMIT 500`;
        return { rows };
      }),
    )
    .get("/api/v1/control/policies", ({ request, set }) =>
      adapt(set, request, async () => {
        await operator(request, "control.read");
        const project = await projectOf(query(request, "projectId") ?? "*");
        const policy = await engineOf(deps).policy(project);
        return {
          ...policy,
          preview: policy.rules.map(describeRule),
          history: await engineOf(deps).policyHistory(project),
        };
      }),
    )
    .put("/api/v1/control/policies", ({ request, set }) =>
      adapt(set, request, async () => {
        const by = await operator(request, "control.write");
        const body = await readObject(request);
        rejectUnknown(body, ["projectId", "rules", "expectedVersion", "note"]);
        const project = await projectOf(requireString(body, "projectId", 80));
        const note = body.note === undefined ? undefined : requireString(body, "note", 300);
        const saved = await core(
          engineOf(deps).savePolicy(project, body.rules, by, Number(body.expectedVersion), note),
        );
        return { ...saved, preview: saved.rules.map(describeRule) };
      }),
    )
    .post("/api/v1/control/policies/draft", ({ request, set }) =>
      adapt(set, request, async () => {
        await operator(request, "control.read");
        const body = await readObject(request);
        rejectUnknown(body, ["text"]);
        return draftRules(requireString(body, "text", 1000), { actions: RULE_WORDS });
      }),
    )
    .post("/api/v1/control/policies/simulate", ({ request, set }) =>
      adapt(set, request, async () => {
        await operator(request, "control.read");
        const body = await readObject(request);
        rejectUnknown(body, ["projectId", "rules", "days"]);
        const project = await projectOf(requireString(body, "projectId", 80));
        const days = body.days ?? 30;
        if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > 90) {
          throw new HttpError(400, "invalid_payload", "days must be 1 to 90");
        }
        const rules = await core((async () => validateRules(body.rules))());
        const everywhere = project === "*";
        const history = await auditHistory(deps, everywhere ? null : project, days as number);
        // Rules saved for the other level still apply, so they take part in the simulation.
        const policies = [{ project, version: 0, rules }];
        if (!everywhere) policies.push(await engineOf(deps).policy("*"));
        else {
          for (const id of new Set(history.map((event) => event.request.project))) {
            policies.push(await engineOf(deps).policy(id));
          }
        }
        const report = simulate(policies, history);
        return { ...report, newlyDenied: report.newlyDenied.slice(0, 100), days };
      }),
    )
    .get("/api/v1/control/approvals", ({ request, set }) =>
      adapt(set, request, async () => {
        await operator(request, "control.read");
        const status = query(request, "status");
        if (status && !STATUSES.includes(status)) throw new HttpError(400, "invalid_payload");
        return {
          approvals: await engineOf(deps).approvals(
            status ? { status: status as ApprovalStatus } : {},
          ),
        };
      }),
    )
    .post("/api/v1/control/approvals/decide", ({ request, set }) =>
      adapt(set, request, async () => {
        const by = await operator(request, "approvals.decide");
        const body = await readObject(request);
        rejectUnknown(body, ["ids", "verdict", "note"]);
        const { ids, verdict } = body;
        if (
          !Array.isArray(ids) ||
          ids.some((id) => typeof id !== "string") ||
          (verdict !== "approve" && verdict !== "reject")
        ) {
          throw new HttpError(400, "invalid_payload");
        }
        const note = body.note === undefined ? {} : { note: requireString(body, "note", 300) };
        return { approvals: await core(engineOf(deps).decide(ids as string[], verdict, by, note)) };
      }),
    )
    .post("/api/v1/control/approvals/revoke", ({ request, set }) =>
      adapt(set, request, async () => {
        const by = await operator(request, "approvals.decide");
        const body = await readObject(request);
        rejectUnknown(body, ["id"]);
        return core(engineOf(deps).revokeApproval(requireString(body, "id", 80), by));
      }),
    )
    .post("/api/v1/control/executions/reconcile", ({ request, set }) =>
      adapt(set, request, async () => {
        const by = await operator(request, "approvals.decide");
        const body = await readObject(request);
        rejectUnknown(body, ["id", "state"]);
        const { state } = body;
        if (state !== "succeeded" && state !== "failed")
          throw new HttpError(400, "invalid_payload");
        const id = requireString(body, "id", 80);
        if (exact((await engineOf(deps).execution(id))?.action ?? ""))
          throw new HttpError(403, "receipt_required");
        return core(engineOf(deps).reconcile(id, { state }, by));
      }),
    )
    .get("/api/v1/control/limits", ({ request, set }) =>
      adapt(set, request, async () => {
        await operator(request, "control.read");
        return { limits: await engineOf(deps).limits(), pauses: await engineOf(deps).pauses() };
      }),
    )
    .post("/api/v1/control/pauses", ({ request, set }) =>
      adapt(set, request, async () => {
        const by = await operator(request, "control.write");
        const body = await readObject(request);
        rejectUnknown(body, ["projectId", "action", "reason", "paused"]);
        const project = await projectOf(requireString(body, "projectId", 80));
        const action = requireString(body, "action", 120);
        if (body.paused === false) await core(engineOf(deps).resume(project, action, by));
        else
          await core(engineOf(deps).pause(project, action, requireString(body, "reason", 300), by));
        return { pauses: await engineOf(deps).pauses() };
      }),
    )
    .post("/api/v1/control/routes", ({ request, set }) =>
      adapt(set, request, async () => {
        const by = await operator(request, "control.write");
        const body = await readObject(request);
        rejectUnknown(body, ["projectId", "connectionId", "operation", "enforced"]);
        const project = await projectOf(requireString(body, "projectId", 80));
        const connectionId = requireString(body, "connectionId", 80);
        const operation = requireString(body, "operation", 120);
        if (project === "*" || typeof body.enforced !== "boolean") {
          throw new HttpError(400, "invalid_payload", "Switch one project at a time");
        }
        if (!(await findConnection(deps.database, connectionId))) {
          throw new HttpError(404, "connection_not_found");
        }
        const { sql } = deps.database;
        if (body.enforced) {
          await sql`
            INSERT INTO gate_routes (project_id, connection_id, operation, created_by)
            VALUES (${project}, ${connectionId}, ${operation}, ${by})
            ON CONFLICT DO NOTHING`;
        } else {
          await sql`
            DELETE FROM gate_routes WHERE project_id = ${project}
              AND connection_id = ${connectionId} AND operation = ${operation}`;
        }
        return { projectId: project, connectionId, operation, enforced: body.enforced };
      }),
    )
    .post("/api/v1/actions/check", ({ request, set }) =>
      adapt(set, request, async () => {
        const { action, facts, observed } = await submitted(deps, await actorOf(request), request, [
          "observed",
        ]);
        const decision = await core(
          engineOf(deps).check(action, facts, observed ? "shadow" : "check", observed),
        );
        const { id, effect, code, explanation, ruleIds, policyVersions } = decision;
        // An audit-only check must never allocate another execution or approval.
        // Match the exact fingerprint and the currently evaluated rule basis.
        if (exact(action.action) && effect === "review") {
          const [match] = await deps.database.sql`
            select e.id from gate_executions e
            join gate_decisions d on d.id=${id} and d.fingerprint=e.fingerprint
            join gate_approvals a on a.id=e.approval_id and a.execution_id=e.id
            where e.project=${action.project} and e.actor=${action.actor.id}
              and e.idempotency_key=${action.idempotencyKey ?? ""}
              and a.status='used' and a.basis=${decision.basis}
          `;
          return {
            id,
            effect,
            code,
            explanation,
            ruleIds,
            policyVersions,
            authorizedExecution: match?.id ?? null,
          };
        }
        return { id, effect, code, explanation, ruleIds, policyVersions };
      }),
    )
    .post("/api/v1/actions/begin", ({ request, set }) =>
      adapt(set, request, async () => {
        const { action, facts } = await submitted(deps, await actorOf(request), request);
        return publicBegin(await core(engineOf(deps).begin(action, facts)));
      }),
    )
    .post("/api/v1/actions/complete", ({ request, set }) =>
      adapt(set, request, async () => {
        const actor = await actorOf(request);
        const body = await readObject(request);
        rejectUnknown(body, ["id", "state", "receipt", "errorCode"]);
        const { state } = body;
        if (state !== "succeeded" && state !== "failed" && state !== "unknown") {
          throw new HttpError(400, "invalid_payload");
        }
        const found = await engineOf(deps).execution(requireString(body, "id", 80));
        // The project grant is checked as well, so a revoked service cannot report results.
        if (
          !found ||
          found.actor.split(":")[0] !== actor.serviceId ||
          (exact(found.action) && found.actor !== actorName(actor))
        ) {
          throw new HttpError(404, "execution_not_found");
        }
        const access = await requireActorProject(deps.database, actor, found.project);
        requireScope(access.scopes, "actions.submit");
        if (exact(found.action)) {
          const receipt = body.receipt as { digest?: string; status?: string } | null;
          const [row] = await deps.database
            .sql`select request from gate_executions where id=${found.id}`;
          if (
            !receipt ||
            !row ||
            JSON.parse(row.request).content !== receipt.digest ||
            !(state === "unknown"
              ? receipt.status === "unknown"
              : state === "failed"
                ? receipt.status === "failed"
                : receipt.status === "succeeded" || receipt.status === "partial")
          )
            throw new HttpError(400, "invalid_payload");
          rejectUnknown(receipt, ["digest", "status"]);
          if (found.state === "unknown" && state !== "unknown") {
            return publicExecution(
              await core(engineOf(deps).reconcile(found.id, { state, receipt }, actorName(actor))),
            );
          }
        }
        const errorCode =
          body.errorCode === undefined ? {} : { errorCode: requireString(body, "errorCode", 80) };
        return publicExecution(
          await core(
            engineOf(deps).complete(found.id, {
              state,
              receipt: body.receipt ?? null,
              ...errorCode,
            }),
          ),
        );
      }),
    )
    .post("/api/v1/actions/suppress", ({ request, set }) =>
      adapt(set, request, async () => {
        const actor = await actorOf(request);
        const body = await readObject(request);
        rejectUnknown(body, ["projectId", "recipient", "reason"]);
        const project = requireString(body, "projectId", 80);
        const access = await requireActorProject(deps.database, actor, project);
        requireScope(access.scopes, "actions.submit");
        const recipient = requireString(body, "recipient", 200);
        // Addresses do not belong here. Callers send their own opaque id.
        if (recipient.includes("@")) {
          throw new HttpError(400, "invalid_payload", "Send an opaque recipient id");
        }
        await core(
          engineOf(deps).suppress(
            project,
            recipient,
            requireString(body, "reason", 80),
            actorName(actor),
          ),
        );
        return { suppressed: true };
      }),
    );
}

/** An exact command is named by its group and a hash: `shop:<64 hex digits>`. */
const isKeyOf = (group: string, key: string) =>
  key.startsWith(`${group}:`) && /^[a-f0-9]{64}$/.test(key.slice(group.length + 1));

/** Builds the request on the server. The caller supplies content facts, never its own rights. */
async function submitted(
  deps: AppDeps,
  actor: VerifiedActor,
  request: Request,
  extra: string[] = [],
): Promise<{ action: ActionRequest; facts: Facts; observed: string | undefined }> {
  const body = await readObject(request);
  rejectUnknown(body, [
    "projectId",
    "action",
    "accountId",
    "resource",
    "subject",
    "destination",
    "content",
    "attachments",
    "recipients",
    "scheduledFor",
    "cost",
    "batch",
    "idempotencyKey",
    ...extra,
  ]);
  const { projectId: _projectId, observed: _observed, ...rest } = body;
  const project = requireString(body, "projectId", 80);
  const action = requireString(body, "action", 120);
  const access = Object.hasOwn(SERVICE_ACTIONS, action)
    ? SERVICE_ACTIONS[action]
    : groupAccess(deps.config.serviceActions, action);
  if (!access) throw new HttpError(404, "unknown_operation");
  const granted = await requireActorProject(deps.database, actor, project);
  requireScope(granted.scopes, "actions.submit");
  if (
    Array.isArray(body.recipients) &&
    body.recipients.some((item) => String(item).includes("@"))
  ) {
    throw new HttpError(400, "invalid_payload", "Send opaque recipient ids");
  }
  const group = exactGroup(deps.config.serviceActions, action);
  if (group) {
    const person = actor.actorId;
    if (actor.serviceId !== deps.config.roles.manage)
      throw new HttpError(403, "insufficient_scope");
    if (!person) throw new HttpError(403, "actor_required");
    rejectUnknown(body, [
      "projectId",
      "action",
      "accountId",
      "resource",
      "subject",
      "content",
      "idempotencyKey",
    ]);
    if (
      !/^[a-f0-9]{64}$/.test(requireString(body, "content", 64)) ||
      !/^[a-z0-9][a-z0-9-]{0,80}$/.test(requireString(body, "accountId", 81)) ||
      !isKeyOf(group.name, requireString(body, "idempotencyKey", 100)) ||
      body.subject !== body.idempotencyKey ||
      !requireString(body, "resource", 120)
    )
      throw new HttpError(400, "invalid_payload");
    if (
      access !== "read" &&
      !group.writers.some(
        (writer) =>
          writer.project === project &&
          writer.account === body.accountId &&
          writer.resource === body.resource &&
          writer.actors.includes(person),
      )
    )
      throw new HttpError(403, "live_writes_disabled");
  }
  const block = BLOCKED_ACTIONS[action];
  return {
    action: {
      ...(rest as Partial<ActionRequest>),
      project,
      environment: ENVIRONMENT,
      action,
      actor: { id: actorName(actor), kind: "service" },
    },
    facts: {
      access,
      authority: block
        ? { ok: false, code: "action_not_available", explanation: block }
        : { ok: true },
    },
    observed: body.observed === undefined ? undefined : requireString(body, "observed", 40),
  };
}

function publicExecution(execution: Execution) {
  const { id, state, attempts, receipt, errorCode } = execution;
  return { id, state, attempts, receipt, errorCode };
}

function publicBegin(result: BeginResult) {
  switch (result.status) {
    case "permitted":
      return {
        status: result.status,
        execution: publicExecution(result.execution),
        recipients: result.recipients,
        excluded: result.excluded,
        explanation: result.decision.explanation,
      };
    case "waiting":
      return {
        status: result.status,
        approvalId: result.approval.id,
        explanation: result.decision.explanation,
      };
    case "denied":
      return {
        status: result.status,
        code: result.decision.code,
        explanation: result.decision.explanation,
      };
    default:
      return { status: result.status, execution: publicExecution(result.execution) };
  }
}
