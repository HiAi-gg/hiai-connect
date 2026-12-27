import { randomUUID } from "node:crypto";
import type { Db, Tx } from "../db/sql.js";
import { canonicalJson, fingerprint } from "./canonical.js";
import { evaluate } from "./evaluate.js";
import type { ActionRequest, Decision, Facts, Limit, Pause, Policy, Rule } from "./types.js";
import { ConnectError, isoTime, validateRequest, validateRules } from "./validate.js";

export type DecisionMode = "enforce" | "shadow" | "check";
export type RecordedDecision = Decision & { id: string; fingerprint: string };

export type ApprovalStatus =
  "pending" | "approved" | "rejected" | "revoked" | "superseded" | "used";

export type Approval = {
  id: string;
  project: string;
  environment: string;
  actor: string;
  action: string;
  subject: string;
  batch: string | null;
  fingerprint: string;
  reason: string;
  status: ApprovalStatus | "expired";
  request: ActionRequest;
  requestedAt: string;
  expiresAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  note: string | null;
};

export type ExecutionState = "started" | "succeeded" | "failed" | "unknown";
export type Execution = {
  id: string;
  project: string;
  idempotencyKey: string;
  action: string;
  actor: string;
  connectionId: string | null;
  subject: string | null;
  batch: string | null;
  state: ExecutionState;
  attempts: number;
  approvalId: string | null;
  decisionId: string;
  receipt: unknown;
  errorCode: string | null;
  startedAt: string;
  finishedAt: string | null;
};

export type BeginResult =
  /** Run the action once, then call `complete`. */
  | {
      status: "permitted";
      execution: Execution;
      decision: RecordedDecision;
      recipients: string[] | null;
      excluded: string[];
    }
  /** The action already succeeded. This is its original receipt. */
  | { status: "done"; execution: Execution }
  | { status: "in_progress"; execution: Execution }
  /** The provider may have accepted an earlier attempt. Check there before anything else. */
  | { status: "reconcile"; execution: Execution }
  | { status: "waiting"; approval: Approval; decision: RecordedDecision }
  | { status: "denied"; decision: RecordedDecision };

export type LimitUsage = Limit & { project: string; ruleId: string; used: number; period: string };

export type EngineOptions = {
  now?: () => Date;
  approvalTtlMs?: number;
  fallback?: "review" | "deny";
};

type ApprovalRow = {
  id: string;
  project: string;
  environment: string;
  actor: string;
  action: string;
  subject: string;
  batch: string | null;
  fingerprint: string;
  basis: string;
  recipients: string | null;
  request: string;
  reason: string;
  status: ApprovalStatus;
  requested_at: string;
  expires_at: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  execution_id: string | null;
};

type ExecutionRow = {
  id: string;
  project: string;
  idempotency_key: string;
  action: string;
  actor: string;
  connection_id: string | null;
  subject: string | null;
  batch: string | null;
  fingerprint: string;
  decision_id: string;
  approval_id: string | null;
  state: ExecutionState;
  attempts: number;
  receipt: string | null;
  error_code: string | null;
  started_at: string;
  finished_at: string | null;
};

const WEEK = 7 * 24 * 3600 * 1000;
const RECEIPT_BYTES = 16_384;

/** Decisions, approvals, limits and the single-execution ledger. */
export class Engine {
  private readonly now: () => Date;
  private readonly ttl: number;
  private readonly fallback: "review" | "deny";

  constructor(
    private readonly db: Db,
    options: EngineOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.ttl = options.approvalTtlMs ?? WEEK;
    this.fallback = options.fallback ?? "review";
  }

  /** Explains what would happen. It does not reserve, ask or execute anything. */
  async check(
    input: ActionRequest,
    facts: Facts,
    mode: DecisionMode = "check",
    /** In shadow mode: what the existing mechanism did, for later comparison. */
    observed?: string,
  ) {
    const request = validateRequest(input);
    return this.db.tx(async (tx) =>
      this.record(tx, request, await this.evaluateIn(tx, request, facts), mode, observed),
    );
  }

  /**
   * The only way to start an action that changes something. Everything is evaluated again here, so
   * a permission revoked after the approval still stops the action.
   */
  async begin(input: ActionRequest, facts: Facts): Promise<BeginResult> {
    const request = validateRequest(input);
    const key = request.idempotencyKey;
    if (!key) throw new ConnectError("idempotency_key_required");
    const digest = fingerprint(request);
    return this.db.tx(async (tx) => {
      await tx.lock(`gate:${request.project}`);
      const existing = await this.executionByKey(tx, request.project, key);
      if (existing) {
        if (existing.fingerprint !== digest) {
          throw new ConnectError(
            "idempotency_conflict",
            "This key was used for a different action",
            409,
          );
        }
        if (existing.state === "succeeded")
          return { status: "done", execution: toExecution(existing) };
        if (existing.state === "started") {
          return { status: "in_progress", execution: toExecution(existing) };
        }
        if (existing.state === "unknown") {
          return { status: "reconcile", execution: toExecution(existing) };
        }
      }

      const { kept, excluded } = await this.withoutSuppressed(tx, request);
      const effective: ActionRequest = kept ? { ...request, recipients: kept } : request;
      const evaluated = await this.evaluateIn(tx, effective, facts);
      const deny = async (code: string, explanation: string): Promise<BeginResult> => ({
        status: "denied",
        decision: await this.record(
          tx,
          effective,
          { ...evaluated, effect: "deny", code, explanation },
          "enforce",
        ),
      });
      if (evaluated.effect === "deny") {
        return {
          status: "denied",
          decision: await this.record(tx, effective, evaluated, "enforce"),
        };
      }
      if (kept && kept.length === 0 && excluded.length > 0) {
        return deny("no_recipients", "Every recipient has opted out");
      }

      const over = await this.overBatchLimit(tx, effective, evaluated);
      if (over) return deny("batch_limit_exceeded", over);

      let approvalId: string | null = null;
      if (evaluated.effect === "review") {
        const approval = await this.approvalFor(tx, effective, digest, evaluated, existing?.id);
        if (approval.status !== "approved" && approval.status !== "used") {
          const decision = await this.record(tx, effective, evaluated, "enforce");
          return approval.status === "rejected"
            ? {
                status: "denied",
                decision: {
                  ...decision,
                  effect: "deny",
                  code: "rejected",
                  explanation: "A person rejected this action",
                },
              }
            : { status: "waiting", approval: toApproval(approval, this.now()), decision };
        }
        approvalId = approval.id;
      }

      const executionId = existing?.id ?? `exe_${randomUUID()}`;
      const full = await this.reserve(tx, executionId, effective, evaluated);
      if (full) return deny(full.code, full.explanation);
      const decision = await this.record(tx, effective, evaluated, "enforce");
      const now = this.now().toISOString();
      if (existing) {
        await tx.query(
          `UPDATE gate_executions SET state = 'started', attempts = attempts + 1, decision_id = $2,
             approval_id = $3, error_code = NULL, started_at = $4, finished_at = NULL WHERE id = $1`,
          [executionId, decision.id, approvalId, now],
        );
      } else {
        await tx.query(
          `INSERT INTO gate_executions (id, project, idempotency_key, environment, actor, action,
             connection_id, subject, batch, fingerprint, request, decision_id, approval_id, state,
             attempts, started_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'started', 1, $14)`,
          [
            executionId,
            effective.project,
            key,
            effective.environment,
            effective.actor.id,
            effective.action,
            effective.connectionId ?? null,
            effective.subject ?? null,
            effective.batch ?? null,
            digest,
            withoutRecipients(effective),
            decision.id,
            approvalId,
            now,
          ],
        );
      }
      if (approvalId) {
        await tx.query(
          "UPDATE gate_approvals SET status = 'used', execution_id = $2 WHERE id = $1",
          [approvalId, executionId],
        );
      }
      const row = await this.executionByKey(tx, request.project, key);
      if (!row) throw new ConnectError("internal_error", undefined, 500);
      return {
        status: "permitted",
        execution: toExecution(row),
        decision,
        recipients: kept,
        excluded,
      };
    });
  }

  /** `failed` means the provider surely did nothing. Use `unknown` whenever that is not certain. */
  async complete(
    executionId: string,
    result: { state: "succeeded" | "failed" | "unknown"; receipt?: unknown; errorCode?: string },
  ): Promise<Execution> {
    return this.settle(executionId, ["started"], result);
  }

  /** Records what the provider actually shows for an uncertain action. */
  async reconcile(
    executionId: string,
    result: { state: "succeeded" | "failed"; receipt?: unknown },
    by: string,
  ): Promise<Execution> {
    const execution = await this.settle(executionId, ["unknown"], result);
    await this.db.tx((tx) =>
      this.event(tx, execution.project, by, "execution.reconciled", executionId, {
        state: result.state,
      }),
    );
    return execution;
  }

  /** After a restart, an action that was still running has an unknown result. */
  async recover(olderThanMs: number): Promise<number> {
    const before = new Date(this.now().getTime() - olderThanMs).toISOString();
    return this.db.tx(async (tx) => {
      const rows = await tx.query<{ id: string }>(
        `UPDATE gate_executions SET state = 'unknown', error_code = 'interrupted'
         WHERE state = 'started' AND started_at <= $1 RETURNING id`,
        [before],
      );
      return rows.length;
    });
  }

  async decide(
    ids: readonly string[],
    verdict: "approve" | "reject",
    by: string,
    options: { note?: string; expiresAt?: string } = {},
  ): Promise<Approval[]> {
    if (ids.length === 0 || ids.length > 1000 || new Set(ids).size !== ids.length) {
      throw new ConnectError("invalid_input", "Choose 1 to 1000 different approvals");
    }
    const now = this.now();
    const expiresAt =
      options.expiresAt === undefined ? null : isoTime(options.expiresAt, "expiresAt");
    if (expiresAt && Date.parse(expiresAt) <= now.getTime()) {
      throw new ConnectError("invalid_input", "The approval would already be expired");
    }
    return this.db.tx(async (tx) => {
      const decided: Approval[] = [];
      for (const id of ids) {
        const row = await this.approvalRow(tx, id);
        await tx.lock(`gate:${row.project}`);
        if (row.actor === by) {
          throw new ConnectError("self_approval", "An actor cannot decide its own request", 403);
        }
        if (toApproval(row, now).status !== "pending") {
          throw new ConnectError("approval_not_pending", `Approval ${id} is ${row.status}`, 409);
        }
        const updated = await tx.query<ApprovalRow>(
          `UPDATE gate_approvals SET status = $2, decided_by = $3, decided_at = $4,
             decision_note = $5, expires_at = $6 WHERE id = $1 AND status = 'pending' RETURNING *`,
          [
            id,
            verdict === "approve" ? "approved" : "rejected",
            by,
            now.toISOString(),
            options.note ?? null,
            expiresAt ?? row.expires_at,
          ],
        );
        if (!updated[0]) throw new ConnectError("approval_not_pending", undefined, 409);
        await this.event(tx, row.project, by, `approval.${verdict}`, id, { action: row.action });
        decided.push(toApproval(updated[0], now));
      }
      return decided;
    });
  }

  /** Withdraws a decision that has not been used yet. */
  async revokeApproval(id: string, by: string): Promise<Approval> {
    return this.db.tx(async (tx) => {
      const row = await this.approvalRow(tx, id);
      await tx.lock(`gate:${row.project}`);
      const updated = await tx.query<ApprovalRow>(
        `UPDATE gate_approvals SET status = 'revoked', decided_by = $2, decided_at = $3
         WHERE id = $1 AND status IN ('approved', 'pending') RETURNING *`,
        [id, by, this.now().toISOString()],
      );
      if (!updated[0]) throw new ConnectError("approval_not_revocable", undefined, 409);
      await this.event(tx, row.project, by, "approval.revoke", id, { action: row.action });
      return toApproval(updated[0], this.now());
    });
  }

  async approvals(
    filter: { projects?: readonly string[]; status?: ApprovalStatus; limit?: number } = {},
  ) {
    return this.db.tx(async (tx) => {
      const rows = await tx.query<ApprovalRow>(
        `SELECT * FROM gate_approvals WHERE ($1 = '' OR status = $1) AND ${inProjects(filter.projects, 2)}
         ORDER BY requested_at DESC, id LIMIT 1000`,
        [filter.status ?? "", ...(filter.projects ?? [])],
      );
      return rows
        .map((row) => toApproval(row, this.now()))
        .filter((item) => !filter.status || item.status === filter.status)
        .slice(0, filter.limit ?? 200);
    });
  }

  async policy(project: string): Promise<Policy> {
    return this.db.tx((tx) => this.policyIn(tx, project));
  }

  /** Saves a new version. `expectedVersion` stops two people from overwriting each other. */
  async savePolicy(
    project: string,
    input: unknown,
    by: string,
    expectedVersion: number,
    note?: string,
  ): Promise<Policy> {
    const rules = validateRules(input);
    return this.db.tx(async (tx) => {
      await tx.lock(`gate:${project}`);
      const current = await this.policyIn(tx, project);
      if (current.version !== expectedVersion) {
        throw new ConnectError("policy_changed", `The current version is ${current.version}`, 409);
      }
      const version = current.version + 1;
      await tx.query(
        `INSERT INTO gate_policies (project, version, rules, created_by, note, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [project, version, JSON.stringify(rules), by, note ?? null, this.now().toISOString()],
      );
      await this.event(tx, project, by, "policy.save", `${project}@${version}`, {
        rules: rules.length,
      });
      return { project, version, rules };
    });
  }

  async policyHistory(project: string) {
    return this.db.tx(async (tx) =>
      (
        await tx.query<{
          version: number;
          created_by: string;
          note: string | null;
          created_at: string;
          rules: string;
        }>("SELECT * FROM gate_policies WHERE project = $1 ORDER BY version DESC LIMIT 50", [
          project,
        ])
      ).map((row) => ({
        version: row.version,
        createdBy: row.created_by,
        note: row.note,
        createdAt: row.created_at,
        rules: JSON.parse(row.rules) as Rule[],
      })),
    );
  }

  async pause(project: string, action: string, reason: string, by: string): Promise<void> {
    validateRules([{ id: "pause", effect: "deny", actions: [action] }]);
    await this.db.tx(async (tx) => {
      await tx.lock(`gate:${project}`);
      await tx.query(
        `INSERT INTO gate_pauses (project, action, reason, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (project, action) DO UPDATE SET reason = excluded.reason`,
        [project, action, reason.slice(0, 300), by, this.now().toISOString()],
      );
      await this.event(tx, project, by, "automation.pause", action, { reason });
    });
  }

  async resume(project: string, action: string, by: string): Promise<boolean> {
    return this.db.tx(async (tx) => {
      const rows = await tx.query(
        "DELETE FROM gate_pauses WHERE project = $1 AND action = $2 RETURNING project",
        [project, action],
      );
      if (rows.length > 0) await this.event(tx, project, by, "automation.resume", action, {});
      return rows.length > 0;
    });
  }

  async pauses(): Promise<Pause[]> {
    return this.db.tx((tx) => tx.query<Pause>("SELECT project, action, reason FROM gate_pauses"));
  }

  /** Removes a recipient from every action that has not started yet, approved or not. */
  async suppress(project: string, recipient: string, reason: string, by: string): Promise<void> {
    await this.db.tx(async (tx) => {
      await tx.lock(`gate:${project}`);
      await tx.query(
        `INSERT INTO gate_suppressions (project, recipient, reason, created_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (project, recipient) DO NOTHING`,
        [project, recipient, reason, this.now().toISOString()],
      );
      await this.event(tx, project, by, "recipient.suppress", null, { reason });
    });
  }

  async limits(projects?: readonly string[]): Promise<LimitUsage[]> {
    return this.db.tx(async (tx) => {
      const rows = await tx.query<{ project: string }>(
        "SELECT DISTINCT project FROM gate_policies ORDER BY project",
      );
      const usage: LimitUsage[] = [];
      for (const { project } of rows) {
        if (projects && project !== "*" && !projects.includes(project)) continue;
        for (const rule of (await this.policyIn(tx, project)).rules) {
          for (const limit of rule.limits ?? []) {
            const period = periodOf(limit.per, this.now());
            const used = await this.used(tx, limitKey(project, rule.id, limit), period);
            usage.push({ ...limit, project, ruleId: rule.id, used, period });
          }
        }
      }
      return usage;
    });
  }

  async decisions(filter: { projects?: readonly string[]; limit?: number } = {}) {
    return this.db.tx(async (tx) =>
      (
        await tx.query<{
          id: string;
          project: string;
          actor: string;
          action: string;
          subject: string | null;
          connection_id: string | null;
          effect: string;
          code: string;
          explanation: string;
          rule_ids: string;
          policy_versions: string;
          mode: string;
          observed: string | null;
          created_at: string;
        }>(
          `SELECT * FROM gate_decisions WHERE ${inProjects(filter.projects, 1)}
           ORDER BY created_at DESC, id LIMIT 1000`,
          [...(filter.projects ?? [])],
        )
      )
        .slice(0, filter.limit ?? 200)
        .map((row) => ({
          id: row.id,
          project: row.project,
          actor: row.actor,
          action: row.action,
          subject: row.subject,
          connectionId: row.connection_id,
          effect: row.effect,
          code: row.code,
          explanation: row.explanation,
          ruleIds: JSON.parse(row.rule_ids) as string[],
          policyVersions: JSON.parse(row.policy_versions) as string[],
          mode: row.mode,
          observed: row.observed,
          at: row.created_at,
        })),
    );
  }

  async executions(
    filter: { projects?: readonly string[]; limit?: number } = {},
  ): Promise<Execution[]> {
    return this.db.tx(async (tx) =>
      (
        await tx.query<ExecutionRow>(
          `SELECT * FROM gate_executions WHERE ${inProjects(filter.projects, 1)}
           ORDER BY started_at DESC, id LIMIT 1000`,
          [...(filter.projects ?? [])],
        )
      )
        .slice(0, filter.limit ?? 200)
        .map(toExecution),
    );
  }

  async execution(id: string): Promise<Execution | null> {
    return this.db.tx(async (tx) => {
      const rows = await tx.query<ExecutionRow>("SELECT * FROM gate_executions WHERE id = $1", [
        id,
      ]);
      return rows[0] ? toExecution(rows[0]) : null;
    });
  }

  private async policyIn(tx: Tx, project: string): Promise<Policy> {
    const rows = await tx.query<{ version: number; rules: string }>(
      "SELECT version, rules FROM gate_policies WHERE project = $1 ORDER BY version DESC LIMIT 1",
      [project],
    );
    const row = rows[0];
    return row
      ? { project, version: row.version, rules: JSON.parse(row.rules) as Rule[] }
      : { project, version: 0, rules: [] };
  }

  private async evaluateIn(tx: Tx, request: ActionRequest, facts: Facts): Promise<Decision> {
    return evaluate({
      request,
      facts,
      policies: [await this.policyIn(tx, "*"), await this.policyIn(tx, request.project)],
      pauses: await tx.query<Pause>(
        "SELECT project, action, reason FROM gate_pauses WHERE project IN ('*', $1)",
        [request.project],
      ),
      now: this.now(),
      fallback: this.fallback,
    });
  }

  private async record(
    tx: Tx,
    request: ActionRequest,
    decision: Decision,
    mode: DecisionMode,
    observed?: string,
  ): Promise<RecordedDecision> {
    const id = `dec_${randomUUID()}`;
    const digest = fingerprint(request);
    await tx.query(
      `INSERT INTO gate_decisions (id, project, environment, actor, action, connection_id, subject,
         fingerprint, effect, code, explanation, rule_ids, policy_versions, mode, observed, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [
        id,
        request.project,
        request.environment,
        request.actor.id,
        request.action,
        request.connectionId ?? null,
        request.subject ?? null,
        digest,
        decision.effect,
        decision.code,
        decision.explanation,
        JSON.stringify(decision.ruleIds),
        JSON.stringify(decision.policyVersions),
        mode,
        observed ?? null,
        this.now().toISOString(),
      ],
    );
    return { ...decision, id, fingerprint: digest };
  }

  private async withoutSuppressed(tx: Tx, request: ActionRequest) {
    if (!request.recipients) return { kept: null, excluded: [] as string[] };
    const rows = await tx.query<{ recipient: string }>(
      "SELECT recipient FROM gate_suppressions WHERE project = $1",
      [request.project],
    );
    const blocked = new Set(rows.map((row) => row.recipient));
    return {
      kept: request.recipients.filter((item) => !blocked.has(item)),
      excluded: request.recipients.filter((item) => blocked.has(item)),
    };
  }

  /** Finds the decision for exactly this content, or asks for one. Asking twice returns the same request. */
  private async approvalFor(
    tx: Tx,
    request: ActionRequest,
    digest: string,
    decision: Decision,
    executionId: string | undefined,
  ): Promise<ApprovalRow> {
    const subject = request.subject ?? request.idempotencyKey ?? digest;
    const now = this.now();
    const rows = await tx.query<ApprovalRow>(
      `SELECT * FROM gate_approvals WHERE project = $1 AND environment = $2 AND action = $3
         AND subject = $4 AND actor = $5 ORDER BY requested_at DESC, id`,
      [request.project, request.environment, request.action, subject, request.actor.id],
    );
    const recipients = new Set(request.recipients ?? []);
    const covers = (row: ApprovalRow) => {
      if (row.recipients === null) return recipients.size === 0;
      const approved = new Set(JSON.parse(row.recipients) as string[]);
      return [...recipients].every((item) => approved.has(item));
    };
    const current = rows.find(
      (row) =>
        row.fingerprint === digest &&
        row.basis === decision.basis &&
        covers(row) &&
        toApproval(row, now).status !== "expired" &&
        (["pending", "approved", "rejected"].includes(row.status) ||
          (row.status === "used" && row.execution_id === executionId)),
    );
    if (current) return current;
    const id = `apr_${randomUUID()}`;
    await tx.query(
      `UPDATE gate_approvals SET status = 'superseded' WHERE project = $1 AND environment = $2
         AND action = $3 AND subject = $4 AND actor = $5 AND status IN ('pending', 'approved')`,
      [request.project, request.environment, request.action, subject, request.actor.id],
    );
    const created = await tx.query<ApprovalRow>(
      `INSERT INTO gate_approvals (id, project, environment, actor, action, subject, batch, fingerprint,
         basis, recipients, request, reason, status, requested_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'pending', $13, $14) RETURNING *`,
      [
        id,
        request.project,
        request.environment,
        request.actor.id,
        request.action,
        subject,
        request.batch ?? null,
        digest,
        decision.basis,
        request.recipients ? JSON.stringify(request.recipients) : null,
        withoutRecipients(request),
        decision.explanation,
        now.toISOString(),
        new Date(now.getTime() + this.ttl).toISOString(),
      ],
    );
    if (!created[0]) throw new ConnectError("internal_error", undefined, 500);
    return created[0];
  }

  /** Shared limits of a series are checked against its current items, not the ones first approved. */
  private async overBatchLimit(
    tx: Tx,
    request: ActionRequest,
    decision: Decision,
  ): Promise<string | null> {
    if (!request.batch || decision.batchLimits.length === 0) return null;
    const rows = await tx.query<{ request: string }>(
      `SELECT request FROM gate_approvals WHERE project = $1 AND batch = $2
         AND status IN ('pending', 'approved', 'used')
       UNION ALL SELECT request FROM gate_executions WHERE project = $1 AND batch = $2
         AND state <> 'failed'`,
      [request.project, request.batch],
    );
    const items = new Map<string, ActionRequest["cost"]>();
    for (const item of [...rows.map((row) => JSON.parse(row.request) as ActionRequest), request]) {
      items.set(`${item.action}\0${item.subject ?? item.idempotencyKey}`, item.cost);
    }
    for (const limit of decision.batchLimits) {
      if (limit.maxItems !== undefined && items.size > limit.maxItems) {
        return `The series has ${items.size} items, more than ${limit.maxItems} allowed by "${limit.ruleId}"`;
      }
      if (limit.maxCost) {
        let total = 0;
        for (const cost of items.values()) {
          if (!cost || cost.currency !== limit.maxCost.currency) {
            return `The cost of the series is not known in ${limit.maxCost.currency}`;
          }
          total += cost.amount;
        }
        if (total > limit.maxCost.amount) {
          return `The series costs ${total}, more than ${limit.maxCost.amount} ${limit.maxCost.currency}`;
        }
      }
    }
    return null;
  }

  private async reserve(
    tx: Tx,
    executionId: string,
    request: ActionRequest,
    decision: Decision,
  ): Promise<{ code: string; explanation: string } | null> {
    const wanted: Array<{ key: string; period: string; amount: number }> = [];
    for (const limit of [...decision.limits].sort((a, b) => (a.project < b.project ? -1 : 1))) {
      let amount = 1;
      if (limit.unit === "recipients") amount = request.recipients?.length ?? 0;
      if (limit.unit === "cost") {
        if (!request.cost || request.cost.currency !== limit.currency) {
          return {
            code: "cost_unknown",
            explanation: `Limit "${limit.ruleId}" needs the cost in ${limit.currency}`,
          };
        }
        amount = request.cost.amount;
      }
      const key = limitKey(limit.project, limit.ruleId, limit);
      if (limit.project === "*") await tx.lock(`gate:limit:${key}`);
      const period = periodOf(limit.per, this.now());
      const used = await this.used(tx, key, period, executionId);
      if (used + amount > limit.max) {
        return {
          code: "limit_exceeded",
          explanation: `Limit "${limit.ruleId}" allows ${limit.max} ${limit.unit} per ${limit.per}; ${used} already used`,
        };
      }
      wanted.push({ key, period, amount });
    }
    for (const item of wanted) {
      await tx.query(
        `INSERT INTO gate_reservations (execution_id, limit_key, period, amount, state)
         VALUES ($1, $2, $3, $4, 'held')
         ON CONFLICT (execution_id, limit_key) DO UPDATE
           SET period = excluded.period, amount = excluded.amount, state = 'held'`,
        [executionId, item.key, item.period, item.amount],
      );
    }
    return null;
  }

  private async used(tx: Tx, key: string, period: string, except = ""): Promise<number> {
    const rows = await tx.query<{ total: number | null }>(
      `SELECT SUM(amount) AS total FROM gate_reservations
       WHERE limit_key = $1 AND period = $2 AND state <> 'released' AND execution_id <> $3`,
      [key, period, except],
    );
    return Number(rows[0]?.total ?? 0);
  }

  private async settle(
    executionId: string,
    from: ExecutionState[],
    result: { state: ExecutionState; receipt?: unknown; errorCode?: string },
  ): Promise<Execution> {
    const receipt = result.receipt === undefined ? null : canonicalJson(result.receipt);
    if (receipt && Buffer.byteLength(receipt) > RECEIPT_BYTES) {
      throw new ConnectError("receipt_too_large");
    }
    return this.db.tx(async (tx) => {
      const found = await tx.query<ExecutionRow>("SELECT * FROM gate_executions WHERE id = $1", [
        executionId,
      ]);
      const row = found[0];
      if (!row) throw new ConnectError("execution_not_found", undefined, 404);
      await tx.lock(`gate:${row.project}`);
      const updated = await tx.query<ExecutionRow>(
        `UPDATE gate_executions SET state = $2, receipt = $3, error_code = $4, finished_at = $5
         WHERE id = $1 AND state IN (${from.map((state) => `'${state}'`).join(", ")}) RETURNING *`,
        [executionId, result.state, receipt, result.errorCode ?? null, this.now().toISOString()],
      );
      if (!updated[0]) {
        // Reporting the same result twice is fine. Changing a final result is not.
        const now = await tx.query<ExecutionRow>("SELECT * FROM gate_executions WHERE id = $1", [
          executionId,
        ]);
        if (now[0]?.state === result.state && now[0].receipt === receipt)
          return toExecution(now[0]);
        throw new ConnectError("execution_already_settled", undefined, 409);
      }
      if (result.state !== "unknown") {
        await tx.query("UPDATE gate_reservations SET state = $2 WHERE execution_id = $1", [
          executionId,
          result.state === "succeeded" ? "spent" : "released",
        ]);
      }
      return toExecution(updated[0]);
    });
  }

  private async executionByKey(tx: Tx, project: string, key: string) {
    const rows = await tx.query<ExecutionRow>(
      "SELECT * FROM gate_executions WHERE project = $1 AND idempotency_key = $2",
      [project, key],
    );
    return rows[0];
  }

  private async approvalRow(tx: Tx, id: string): Promise<ApprovalRow> {
    const rows = await tx.query<ApprovalRow>("SELECT * FROM gate_approvals WHERE id = $1", [id]);
    if (!rows[0]) throw new ConnectError("approval_not_found", undefined, 404);
    return rows[0];
  }

  private async event(
    tx: Tx,
    project: string,
    actor: string,
    kind: string,
    target: string | null,
    detail: unknown,
  ): Promise<void> {
    await tx.query(
      `INSERT INTO gate_events (id, project, actor, kind, target, detail, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        `evt_${randomUUID()}`,
        project,
        actor,
        kind,
        target,
        JSON.stringify(detail),
        this.now().toISOString(),
      ],
    );
  }
}

/** `undefined` means every project, an empty list means none. */
function inProjects(projects: readonly string[] | undefined, first: number): string {
  if (!projects) return "1 = 1";
  if (projects.length === 0) return "1 = 0";
  return `project IN (${projects.map((_, index) => `$${first + index}`).join(", ")})`;
}

/** Recipients are stored once, in their own column. */
function withoutRecipients(request: ActionRequest): string {
  const { recipients: _recipients, ...stored } = request;
  return JSON.stringify(stored);
}

function limitKey(project: string, ruleId: string, limit: Limit): string {
  return `${project}/${ruleId}/${limit.unit}/${limit.per}${limit.currency ? `/${limit.currency}` : ""}`;
}

/** Calendar periods in UTC. */
export function periodOf(per: Limit["per"], now: Date): string {
  if (per === "total") return "total";
  return now.toISOString().slice(0, per === "hour" ? 13 : per === "day" ? 10 : 7);
}

function toApproval(row: ApprovalRow, now: Date): Approval {
  const open = row.status === "pending" || row.status === "approved";
  return {
    id: row.id,
    project: row.project,
    environment: row.environment,
    actor: row.actor,
    action: row.action,
    subject: row.subject,
    batch: row.batch,
    fingerprint: row.fingerprint,
    reason: row.reason,
    status: open && Date.parse(row.expires_at) <= now.getTime() ? "expired" : row.status,
    request: JSON.parse(row.request) as ActionRequest,
    requestedAt: row.requested_at,
    expiresAt: row.expires_at,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    note: row.decision_note,
  };
}

function toExecution(row: ExecutionRow): Execution {
  return {
    id: row.id,
    project: row.project,
    idempotencyKey: row.idempotency_key,
    action: row.action,
    actor: row.actor,
    connectionId: row.connection_id,
    subject: row.subject,
    batch: row.batch,
    state: row.state,
    attempts: row.attempts,
    approvalId: row.approval_id,
    decisionId: row.decision_id,
    receipt: row.receipt === null ? null : JSON.parse(row.receipt),
    errorCode: row.error_code,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}
