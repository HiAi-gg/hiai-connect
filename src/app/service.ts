import { randomBytes, randomUUID } from "node:crypto";
import { githubAdapter } from "../adapters/github.js";
import { SANDBOX_SCHEMA, sandboxAdapter } from "../adapters/sandbox.js";
import type { Adapter } from "../adapters/types.js";
import { AdapterError } from "../adapters/types.js";
import { canonicalJson, sha256 } from "../core/canonical.js";
import { type BeginResult, Engine, type EngineOptions } from "../core/engine.js";
import { evaluate } from "../core/evaluate.js";
import type { ActionRequest, Effect, Facts, Policy, Rule } from "../core/types.js";
import { ConnectError, isoTime } from "../core/validate.js";
import { GATE_SCHEMA } from "../db/schema.js";
import type { Db } from "../db/sql.js";
import { runSchema } from "../db/sqlite.js";
import { open, seal } from "./secrets.js";

const APP_SCHEMA = `CREATE TABLE IF NOT EXISTS app_projects (
  id text PRIMARY KEY,
  created_at text NOT NULL
);
CREATE TABLE IF NOT EXISTS app_tokens (
  hash text PRIMARY KEY,
  name text NOT NULL UNIQUE,
  role text NOT NULL,
  projects text NOT NULL,
  created_at text NOT NULL
);
CREATE TABLE IF NOT EXISTS app_connections (
  id text PRIMARY KEY,
  project text NOT NULL REFERENCES app_projects (id),
  adapter text NOT NULL,
  label text NOT NULL,
  status text NOT NULL,
  credential text,
  resources text NOT NULL,
  operations text NOT NULL,
  expires_at text,
  checked_at text,
  check_code text,
  created_at text NOT NULL
)`;

export type Principal = { name: string; role: "owner" | "agent"; projects: string[] };

export type Connection = {
  id: string;
  project: string;
  adapter: string;
  label: string;
  status: "active" | "needs_attention" | "revoked";
  resources: string[];
  operations: string[];
  expiresAt: string | null;
  checkedAt: string | null;
  checkCode: string | null;
  /** What to do when the connection does not work. */
  fix: string | null;
};

/** What a set of rules does with one operation that a connection already includes. */
export type ForecastRow = {
  connection: string;
  operation: string;
  access: Facts["access"];
  effect: Effect;
  explanation: string;
};

export type RunInput = {
  connectionId: string;
  operation: string;
  input: Record<string, unknown>;
  batch?: string;
  idempotencyKey?: string;
};

export type RunResult =
  | {
      status: "succeeded";
      repeated: boolean;
      receiptId: string;
      output: unknown;
      excluded: string[];
    }
  | { status: "waiting"; approvalId: string; explanation: string }
  | { status: "denied"; code: string; explanation: string }
  | {
      status: "failed" | "unknown" | "in_progress";
      receiptId: string;
      code: string;
      explanation: string;
    };

type ConnectionRow = {
  id: string;
  project: string;
  adapter: string;
  label: string;
  status: Connection["status"];
  credential: string | null;
  resources: string;
  operations: string;
  expires_at: string | null;
  checked_at: string | null;
  check_code: string | null;
};

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const FIXES: Record<string, string> = {
  credential_missing: "Add a credential with `connection rotate`.",
  credential_rejected: "The provider refused this credential. Create a new one and rotate it.",
  credential_expired: "The credential has expired. Create a new one and rotate it.",
  provider_forbidden: "The credential lacks permission for a bound resource.",
  resource_not_found: "A bound resource does not exist, or the credential cannot see it.",
  provider_rate_limited: "The provider asked to slow down. Check again later.",
  provider_unreachable: "The provider did not answer. Check the network, then check again.",
};

export type ServiceOptions = EngineOptions & {
  key: Buffer;
  adapters?: Adapter[];
  timeoutMs?: number;
};

export class Service {
  readonly engine: Engine;
  readonly adapters: Map<string, Adapter>;
  private readonly now: () => Date;

  private constructor(
    private readonly db: Db,
    private readonly options: ServiceOptions,
  ) {
    if (options.key.length !== 32)
      throw new ConnectError("invalid_key", "The key must be 32 bytes");
    this.now = options.now ?? (() => new Date());
    this.engine = new Engine(db, options);
    this.adapters = new Map(
      (options.adapters ?? [sandboxAdapter(db), githubAdapter()]).map((item) => [item.id, item]),
    );
  }

  static async open(db: Db, options: ServiceOptions): Promise<Service> {
    for (const schema of [GATE_SCHEMA, APP_SCHEMA, SANDBOX_SCHEMA]) await runSchema(db, schema);
    const service = new Service(db, options);
    // A running action never outlives twice the provider timeout.
    await service.engine.recover((options.timeoutMs ?? 20_000) * 2);
    return service;
  }

  close(): Promise<void> {
    return this.db.close();
  }

  async createProject(id: string): Promise<void> {
    if (!ID.test(id)) throw new ConnectError("invalid_input", "Use lower-case letters, digits, -");
    await this.db.tx((tx) =>
      tx.query(
        "INSERT INTO app_projects (id, created_at) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
        [id, this.now().toISOString()],
      ),
    );
  }

  async projects(principal: Principal): Promise<string[]> {
    const rows = await this.db.tx((tx) =>
      tx.query<{ id: string }>("SELECT id FROM app_projects ORDER BY id"),
    );
    const scope = this.scope(principal);
    return rows.map((row) => row.id).filter((id) => !scope || scope.includes(id));
  }

  /** Shows what the given rules would do with a plain agent call. It saves and runs nothing. */
  async forecast(principal: Principal, project: string, rules: Rule[]): Promise<ForecastRow[]> {
    const policies: Policy[] = [{ project, version: 0, rules }];
    if (project !== "*") policies.push(await this.engine.policy("*"));
    const pauses = await this.engine.pauses();
    const rows: ForecastRow[] = [];
    for (const connection of await this.connections(principal)) {
      if (connection.status === "revoked") continue;
      if (project !== "*" && connection.project !== project) continue;
      for (const item of this.operations(connection.adapter)) {
        if (!connection.operations.includes(item.name)) continue;
        const resource = connection.resources[0];
        const { effect, explanation } = evaluate({
          request: {
            project: connection.project,
            environment: "default",
            actor: { id: "any-agent", kind: "agent" },
            action: item.name,
            connectionId: connection.id,
            ...(resource ? { resource } : {}),
          },
          facts: { access: item.access, authority: { ok: true } },
          policies,
          pauses,
          now: this.now(),
        });
        rows.push({
          connection: connection.label,
          operation: item.name,
          access: item.access,
          effect,
          explanation,
        });
      }
    }
    return rows;
  }

  /** Returns the token once. Only its hash is stored. */
  async createToken(name: string, role: Principal["role"], projects: string[]): Promise<string> {
    if (!ID.test(name)) throw new ConnectError("invalid_input", "The token name is not valid");
    if (role === "agent" && projects.length === 0) {
      throw new ConnectError("invalid_input", "An agent needs at least one project");
    }
    const token = `hct_${randomBytes(32).toString("base64url")}`;
    await this.db.tx(async (tx) => {
      for (const project of projects) await this.requireProject(project, tx);
      const taken = await tx.query("SELECT name FROM app_tokens WHERE name = $1", [name]);
      if (taken.length > 0) throw new ConnectError("name_taken", undefined, 409);
      await tx.query(
        "INSERT INTO app_tokens (hash, name, role, projects, created_at) VALUES ($1, $2, $3, $4, $5)",
        [sha256(token), name, role, JSON.stringify(projects), this.now().toISOString()],
      );
    });
    return token;
  }

  async revokeToken(name: string): Promise<boolean> {
    return this.db.tx(
      async (tx) =>
        (await tx.query("DELETE FROM app_tokens WHERE name = $1 RETURNING name", [name])).length >
        0,
    );
  }

  async authenticate(token: string): Promise<Principal> {
    const rows = await this.db.tx((tx) =>
      tx.query<{ name: string; role: Principal["role"]; projects: string }>(
        "SELECT name, role, projects FROM app_tokens WHERE hash = $1",
        [sha256(token)],
      ),
    );
    const row = rows[0];
    if (!row) throw new ConnectError("unauthorized", "The token is not valid", 401);
    return { name: row.name, role: row.role, projects: JSON.parse(row.projects) as string[] };
  }

  /** `null` means every project. */
  scope(principal: Principal): string[] | undefined {
    return principal.role === "owner" ? undefined : principal.projects;
  }

  requireOwner(principal: Principal): void {
    if (principal.role !== "owner") {
      throw new ConnectError("owner_required", "Only the owner can do this", 403);
    }
  }

  async addConnection(input: {
    project: string;
    adapter: string;
    label: string;
    resources: string[];
    operations?: string[];
    credential?: string;
    expiresAt?: string;
  }): Promise<Connection> {
    const adapter = this.adapter(input.adapter);
    if (!input.label || input.label.length > 100) throw new ConnectError("invalid_input", "label");
    const operations = input.operations ?? Object.keys(adapter.operations);
    for (const operation of operations) {
      if (!Object.hasOwn(adapter.operations, operation))
        throw new ConnectError("unknown_operation");
    }
    if (
      input.resources.length === 0 ||
      input.resources.length > 100 ||
      input.resources.some((item) => !/^[A-Za-z0-9._:@/+-]{1,200}$/.test(item))
    ) {
      throw new ConnectError("invalid_input", "Name the exact resources this connection may use");
    }
    if (adapter.needsCredential && !input.credential) throw new ConnectError("credential_missing");
    const expiresAt = input.expiresAt ? isoTime(input.expiresAt, "expiresAt") : null;
    const id = `con_${randomUUID()}`;
    await this.db.tx(async (tx) => {
      await this.requireProject(input.project, tx);
      await tx.query(
        `INSERT INTO app_connections (id, project, adapter, label, status, credential, resources,
           operations, expires_at, created_at) VALUES ($1, $2, $3, $4, 'needs_attention', $5, $6, $7, $8, $9)`,
        [
          id,
          input.project,
          adapter.id,
          input.label,
          input.credential ? seal(this.options.key, id, input.credential) : null,
          JSON.stringify(input.resources),
          JSON.stringify(operations),
          expiresAt,
          this.now().toISOString(),
        ],
      );
    });
    return this.checkConnection(id);
  }

  /** Proves access with a harmless read of every bound resource. */
  async checkConnection(id: string): Promise<Connection> {
    const row = await this.connectionRow(id);
    if (row.status === "revoked") return toConnection(row);
    const code = await this.probe(row, this.credentialOf(row));
    const updated = await this.db.tx((tx) =>
      tx.query<ConnectionRow>(
        `UPDATE app_connections SET status = $2, checked_at = $3, check_code = $4
         WHERE id = $1 AND status <> 'revoked' RETURNING *`,
        [id, code ? "needs_attention" : "active", this.now().toISOString(), code],
      ),
    );
    return toConnection(updated[0] ?? (await this.connectionRow(id)));
  }

  /** The new credential must work before it replaces the old one. */
  async rotateConnection(id: string, credential: string, expiresAt?: string): Promise<Connection> {
    const row = await this.connectionRow(id);
    if (row.status === "revoked") throw new ConnectError("connection_revoked", undefined, 409);
    const expiry = expiresAt ? isoTime(expiresAt, "expiresAt") : null;
    const code = await this.probe({ ...row, expires_at: expiry }, credential);
    if (code) throw new ConnectError(code, FIXES[code], 409);
    const updated = await this.db.tx((tx) =>
      tx.query<ConnectionRow>(
        `UPDATE app_connections SET credential = $2, expires_at = $3, status = 'active',
           checked_at = $4, check_code = NULL WHERE id = $1 AND status <> 'revoked' RETURNING *`,
        [id, seal(this.options.key, id, credential), expiry, this.now().toISOString()],
      ),
    );
    if (!updated[0]) throw new ConnectError("connection_revoked", undefined, 409);
    return toConnection(updated[0]);
  }

  /** Deletes the stored credential. Revoke it at the provider as well. */
  async revokeConnection(id: string): Promise<Connection> {
    const rows = await this.db.tx((tx) =>
      tx.query<ConnectionRow>(
        "UPDATE app_connections SET status = 'revoked', credential = NULL WHERE id = $1 RETURNING *",
        [id],
      ),
    );
    if (!rows[0]) throw new ConnectError("connection_not_found", undefined, 404);
    return toConnection(rows[0]);
  }

  async connections(principal: Principal): Promise<Connection[]> {
    const rows = await this.db.tx((tx) =>
      tx.query<ConnectionRow>("SELECT * FROM app_connections ORDER BY created_at, id"),
    );
    const scope = this.scope(principal);
    return rows.filter((row) => !scope || scope.includes(row.project)).map(toConnection);
  }

  operations(adapterId: string) {
    return Object.entries(this.adapter(adapterId).operations).map(([name, item]) => ({
      name,
      access: item.access,
      description: item.description,
      input: item.input,
    }));
  }

  /** Explains the result without running or asking for anything. */
  async explain(principal: Principal, run: RunInput) {
    const { request, facts } = await this.prepare(principal, run);
    const { id, effect, code, explanation, ruleIds, policyVersions } = await this.engine.check(
      request,
      facts,
    );
    return { decisionId: id, effect, code, explanation, ruleIds, policyVersions };
  }

  async run(principal: Principal, run: RunInput): Promise<RunResult> {
    const { request, facts, row, operation } = await this.prepare(principal, run);
    const begun = await this.engine.begin(request, facts);
    if (begun.status !== "permitted") return settled(begun);
    const { execution } = begun;
    try {
      const output = await operation.execute(run.input, {
        credential: this.credentialOf(row),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 20_000),
        idempotencyKey: `${request.project}:${execution.idempotencyKey}`,
        recipients: begun.recipients,
      });
      // A read result can be private, so its receipt keeps only a digest.
      const receipt =
        operation.access === "read" ? { digest: sha256(canonicalJson(output)) } : output;
      await this.engine.complete(execution.id, { state: "succeeded", receipt });
      return {
        status: "succeeded",
        repeated: false,
        receiptId: execution.id,
        output,
        excluded: begun.excluded,
      };
    } catch (error) {
      const known = error instanceof AdapterError;
      const state = known && error.certain ? "failed" : "unknown";
      const code = known ? error.code : "unexpected_error";
      await this.engine.complete(execution.id, { state, errorCode: code });
      return {
        status: state,
        receiptId: execution.id,
        code,
        explanation:
          state === "failed"
            ? (FIXES[code] ?? "The provider did not perform the action. It is safe to try again.")
            : "The provider may have performed the action. Check there, then record the result.",
      };
    }
  }

  async exportData() {
    const owner: Principal = { name: "export", role: "owner", projects: [] };
    const projects = await this.projects(owner);
    const policies: Policy[] = [];
    for (const id of ["*", ...projects]) {
      policies.push(await this.engine.policy(id));
    }
    return {
      format: "hiai-connect-export/1",
      projects,
      connections: await this.connections(owner),
      policies,
      approvals: await this.engine.approvals({ limit: 1000 }),
      executions: await this.engine.executions({ limit: 1000 }),
      decisions: await this.engine.decisions({ limit: 1000 }),
    };
  }

  private async prepare(principal: Principal, run: RunInput) {
    const row = await this.connectionRow(run.connectionId).catch(() => null);
    // The same answer for a foreign and a missing connection, so ids cannot be probed.
    const scope = this.scope(principal);
    if (!row || (scope && !scope.includes(row.project))) {
      throw new ConnectError("connection_not_found", "No such connection for this agent", 404);
    }
    const adapter = this.adapter(row.adapter);
    const operation = Object.hasOwn(adapter.operations, run.operation)
      ? adapter.operations[run.operation]
      : undefined;
    if (!operation) throw new ConnectError("unknown_operation", undefined, 404);
    if (!run.input || typeof run.input !== "object" || Array.isArray(run.input)) {
      throw new ConnectError("invalid_input", "input must be an object");
    }
    const described = operation.describe(run.input);
    const content = sha256(canonicalJson(run.input));
    const read = operation.access === "read";
    const request: ActionRequest = {
      ...described,
      project: row.project,
      environment: "default",
      actor: { id: principal.name, kind: principal.role === "owner" ? "user" : "agent" },
      action: run.operation,
      connectionId: row.id,
      content,
      subject: described.subject ?? `input:${content}`,
      idempotencyKey:
        run.idempotencyKey ??
        (read ? `read:${randomUUID()}` : `${run.operation}:${row.id}:${content}`),
      ...(run.batch ? { batch: run.batch } : {}),
    };
    return {
      request,
      facts: this.facts(row, run.operation, operation.access, described.resource),
      row,
      operation,
    };
  }

  private facts(
    row: ConnectionRow,
    operation: string,
    access: Facts["access"],
    resource: string | undefined,
  ): Facts {
    const no = (code: string, explanation: string): Facts => ({
      access,
      authority: { ok: false, code, explanation },
    });
    if (row.status === "revoked") return no("connection_revoked", "This connection was revoked");
    if (expired(row, this.now())) return no("credential_expired", FIXES.credential_expired ?? "");
    if (row.status !== "active") {
      return no(
        "connection_unhealthy",
        FIXES[row.check_code ?? ""] ?? "Check this connection first",
      );
    }
    if (!(JSON.parse(row.operations) as string[]).includes(operation)) {
      return no("operation_not_granted", "This connection does not include the operation");
    }
    if (!resource || !(JSON.parse(row.resources) as string[]).includes(resource)) {
      return no("resource_not_granted", "This connection does not include the resource");
    }
    return { access, authority: { ok: true } };
  }

  private async probe(row: ConnectionRow, credential: string | null): Promise<string | null> {
    const adapter = this.adapter(row.adapter);
    if (adapter.needsCredential && !credential) return "credential_missing";
    if (expired(row, this.now())) return "credential_expired";
    try {
      await adapter.check(
        credential,
        JSON.parse(row.resources) as string[],
        AbortSignal.timeout(this.options.timeoutMs ?? 20_000),
      );
      return null;
    } catch (error) {
      return error instanceof AdapterError ? error.code : "check_failed";
    }
  }

  private credentialOf(row: ConnectionRow): string | null {
    return row.credential ? open(this.options.key, row.id, row.credential) : null;
  }

  private adapter(id: string): Adapter {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new ConnectError("unknown_adapter", undefined, 404);
    return adapter;
  }

  private async connectionRow(id: string): Promise<ConnectionRow> {
    const rows = await this.db.tx((tx) =>
      tx.query<ConnectionRow>("SELECT * FROM app_connections WHERE id = $1", [id]),
    );
    if (!rows[0]) throw new ConnectError("connection_not_found", undefined, 404);
    return rows[0];
  }

  private async requireProject(
    id: string,
    tx: { query: <T>(sql: string, p: string[]) => Promise<T[]> },
  ) {
    const rows = await tx.query("SELECT id FROM app_projects WHERE id = $1", [id]);
    if (rows.length === 0) throw new ConnectError("project_not_found", undefined, 404);
  }
}

function expired(row: ConnectionRow, now: Date): boolean {
  return row.expires_at !== null && Date.parse(row.expires_at) <= now.getTime();
}

function toConnection(row: ConnectionRow): Connection {
  return {
    id: row.id,
    project: row.project,
    adapter: row.adapter,
    label: row.label,
    status: row.status,
    resources: JSON.parse(row.resources) as string[],
    operations: JSON.parse(row.operations) as string[],
    expiresAt: row.expires_at,
    checkedAt: row.checked_at,
    checkCode: row.check_code,
    fix: row.check_code ? (FIXES[row.check_code] ?? "Check the connection again.") : null,
  };
}

function settled(result: Exclude<BeginResult, { status: "permitted" }>): RunResult {
  switch (result.status) {
    case "done":
      return {
        status: "succeeded",
        repeated: true,
        receiptId: result.execution.id,
        output: result.execution.receipt,
        excluded: [],
      };
    case "in_progress":
      return {
        status: "in_progress",
        receiptId: result.execution.id,
        code: "in_progress",
        explanation: "The same action is already running",
      };
    case "reconcile":
      return {
        status: "unknown",
        receiptId: result.execution.id,
        code: "reconcile_required",
        explanation:
          "An earlier attempt has no confirmed result. The owner must check the provider.",
      };
    case "waiting":
      return {
        status: "waiting",
        approvalId: result.approval.id,
        explanation: result.decision.explanation,
      };
    case "denied":
      return {
        status: "denied",
        code: result.decision.code,
        explanation: result.decision.explanation,
      };
  }
}
