import type { AppDeps } from "../deps.js";
import { operationsForProvider } from "../operations/fixed.js";
import { ROLES } from "../providers/catalog.js";
import { operationAccess } from "./actions.js";

type Row = {
  id: string;
  project_id: string;
  provider: string;
  auth_kind: string;
  status: string;
  health: string;
  display_name: string | null;
  scopes: string[];
  verified_scopes: string[];
  token_expires_at: Date | string | null;
  refresh_generation: number;
  updated_at: Date | string;
  has_credential: boolean;
  bound_resources: Record<string, unknown>;
  source_service: string | null;
};

/** Drizzle turns off date parsing on the shared client, so raw queries may return text. */
export const iso = (value: Date | string) => new Date(value).toISOString();
export const daysAgo = (deps: AppDeps, days: number) =>
  iso(new Date(deps.now().getTime() - days * 86_400_000));

export type Problem = { code: string; message: string; fix: string };

/** Everything the panel shows about connections. Metadata only, no credentials. */
export async function overview(deps: AppDeps) {
  const { sql } = deps.database;
  const [projects, connections, grants, usage, failures, routes] = await Promise.all([
    sql<{ id: string; display_name: string; source_service: string }[]>`
      SELECT id, display_name, source_service FROM projects ORDER BY display_name, id`,
    sql<Row[]>`
      SELECT id, project_id, provider, auth_kind, status, health, display_name, scopes,
        verified_scopes, token_expires_at, refresh_generation, updated_at, bound_resources, source_service,
        ciphertext IS NOT NULL AS has_credential
      FROM connections ORDER BY provider, id`,
    sql<{ service_id: string; project_id: string; scopes: string[] }[]>`
      SELECT service_id, project_id, scopes FROM service_grants ORDER BY service_id, project_id`,
    sql<
      {
        connection_id: string;
        actor_service: string;
        classification: string;
        uses: number;
        last_used: Date | string;
      }[]
    >`
      SELECT connection_id, actor_service, classification, count(*)::int AS uses,
        max(created_at) AS last_used
      FROM audit_events
      WHERE action = 'operation.execute' AND connection_id IS NOT NULL
        AND actor_service IS NOT NULL AND classification IS NOT NULL
        AND created_at > ${daysAgo(deps, 30)}::timestamptz
      GROUP BY connection_id, actor_service, classification`,
    sql<{ connection_id: string; failures: number }[]>`
      SELECT connection_id, count(*)::int AS failures FROM audit_events
      WHERE action IN ('operation.failed', 'operation.denied') AND connection_id IS NOT NULL
        AND created_at > ${daysAgo(deps, 7)}::timestamptz
      GROUP BY connection_id`,
    sql<{ project_id: string; connection_id: string; operation: string }[]>`
      SELECT project_id, connection_id, operation FROM gate_routes`,
  ]);

  return {
    projects: projects.map((row) => ({
      id: row.id,
      name: row.display_name,
      source: row.source_service,
    })),
    connections: connections.map((row) => {
      const used = usage.filter((item) => item.connection_id === row.id);
      const bindings = bindingsOf(deps, row);
      const bound = new Set(bindings.map((item) => item.projectId));
      const problems = problemsOf(row);
      return {
        id: row.id,
        projectId: row.project_id,
        provider: row.provider,
        name: row.display_name ?? row.provider,
        auth: row.auth_kind,
        state:
          row.status === "revoked" ? "revoked" : problems.length ? "needs_attention" : "working",
        status: row.status,
        health: row.health,
        problems,
        permissions: row.verified_scopes.length ? row.verified_scopes : row.scopes,
        tokenExpiresAt: row.token_expires_at ? iso(row.token_expires_at) : null,
        renewal:
          row.auth_kind === "oauth"
            ? "Renewed before use"
            : row.auth_kind === "authorized_user"
              ? "Renewed for each call"
              : "Replaced by hand",
        renewals: row.refresh_generation,
        checkedAt: iso(row.updated_at),
        bindings,
        consumers: grants
          .filter(
            (item) => bound.has(item.project_id) && item.scopes.includes("operations.execute"),
          )
          .map((item) => item.service_id)
          .filter((item, index, all) => all.indexOf(item) === index),
        operations: operationsOf(row, used).map((name) => ({
          name,
          access: operationAccess(name),
          uses30d: used
            .filter((item) => item.classification === name)
            .reduce((total, item) => total + item.uses, 0),
        })),
        lastUsedAt:
          used
            .map((item) => iso(item.last_used))
            .sort()
            .at(-1) ?? null,
        failures7d: failures.find((item) => item.connection_id === row.id)?.failures ?? 0,
        enforced: routes
          .filter((item) => item.connection_id === row.id)
          .map((item) => ({ projectId: item.project_id, operation: item.operation })),
        ownedBy: row.source_service === ROLES.publish ? row.source_service : null,
        revoke:
          row.source_service === ROLES.publish
            ? `Disconnect the account in ${row.source_service}`
            : "Revoke here, then remove the app at the provider",
        recovery:
          row.source_service === ROLES.publish
            ? `Sign in again in ${row.source_service}. Rules stay in place`
            : "Reconnect the same account. Projects and rules stay in place",
      };
    }),
    external: deps.config.external,
    services: deps.config.trust.map((item) => ({
      id: item.serviceId,
      scopes: item.scopes,
      projects: grants.filter((grant) => grant.service_id === item.serviceId).length,
    })),
    grants: grants.map((item) => ({
      service: item.service_id,
      projectId: item.project_id,
      scopes: item.scopes,
    })),
    liveWrites: deps.config.allowLiveWrites,
  };
}

function bindingsOf(deps: AppDeps, row: Row): Array<{ projectId: string; resource: string }> {
  const portfolio = deps.config.ga4Portfolio;
  if (portfolio?.connectionId === row.id) {
    return portfolio.bindings.map((item) => ({
      projectId: item.projectId,
      resource: item.hostname,
    }));
  }
  const shared = (deps.config.intelligenceBindings ?? []).filter(
    (item) => item.connectionId === row.id,
  );
  if (shared.length) {
    return shared.map((item) => ({
      projectId: item.projectId,
      resource: "hostname" in item ? item.siteUrl : `customer ${item.customerId}`,
    }));
  }
  const own = Object.values(row.bound_resources ?? {}).filter((item) => typeof item === "string");
  return [{ projectId: row.project_id, resource: own.join(", ") || "No resource is bound" }];
}

function operationsOf(row: Row, used: Array<{ classification: string }>): string[] {
  const possible =
    row.provider === "google"
      ? row.verified_scopes.some((scope) => scope.endsWith("/webmasters.readonly"))
        ? ["search_console.query"]
        : row.verified_scopes.some((scope) => scope.endsWith("/adwords"))
          ? ["google_ads.keyword_ideas", "google_ads.keyword_volume"]
          : ["ga4.run_report"]
      : operationsForProvider(row.provider);
  return [...new Set([...possible, ...used.map((item) => item.classification)])];
}

function problemsOf(row: Row): Problem[] {
  if (row.status === "revoked") return [];
  const problems: Problem[] = [];
  const reconnect =
    row.source_service === ROLES.publish
      ? `Sign in again in ${row.source_service}`
      : "Reconnect this account";
  if (!row.has_credential) {
    problems.push({
      code: "credential_missing",
      message: "There is no saved sign-in for this connection",
      fix: reconnect,
    });
  }
  if (row.status !== "active") {
    problems.push({
      code: "not_active",
      message: `The connection is ${row.status}`,
      fix: reconnect,
    });
  }
  if (row.has_credential && row.health !== "healthy") {
    problems.push(
      row.health === "unknown"
        ? {
            code: "not_checked",
            message: "It has not been used yet",
            fix: "Run a read to check it",
          }
        : { code: row.health, message: "The provider refused the last renewal", fix: reconnect },
    );
  }
  // A key has no list of permissions, and a moved account proves itself by a successful request.
  if (row.verified_scopes.length === 0 && row.health !== "healthy" && row.auth_kind !== "api_key") {
    problems.push({
      code: "permissions_unknown",
      message: "The provider has not confirmed any permission",
      fix: reconnect,
    });
  }
  return problems;
}
