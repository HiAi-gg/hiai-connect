import type { Sql, TransactionSql } from "postgres";

type ScopeSql = Sql | TransactionSql;
type ScopeActor = { serviceId: string; scopes: readonly string[] };

export async function effectiveScopes(
  sql: ScopeSql,
  actor: ScopeActor,
  projectId: string,
): Promise<string[] | null> {
  const rows = await sql<{ scopes: string[] }[]>`
    SELECT scopes FROM service_grants
    WHERE service_id = ${actor.serviceId} AND project_id = ${projectId}
  `;
  const grantScopes = rows[0]?.scopes;
  if (!grantScopes) return null;
  return actor.scopes.filter((scope) => grantScopes.includes(scope));
}

// Connection work already holds the connection advisory lock and the connection
// row. This FOR UPDATE is next. Grant mutations never take the connection lock;
// their UPDATE or DELETE waits on this row. A plain SELECT is not a fence.
// Provider callers open savepoint connect_grant_fence once. Each fresh attempt
// locks this row, starts that attempt, then rolls the savepoint back. ROLLBACK
// TO releases only the grant row and keeps the savepoint, so a later attempt
// can lock the row again. Backoff sleeps after that release. A removal or
// narrowing that committed in between is visible to the next attempt, and that
// attempt does not call the provider. A round trip that already started is
// still awaited. Refresh is one POST. It rolls this savepoint back once before
// any credential write and must not roll it back again: a second rollback would
// undo those writes. OAuth exchange is one POST in its own transaction, which
// commits before the response is awaited, and it does not use this savepoint.
// Reconnect, connection revoke, and the OAuth credential write hold the row
// until they commit. Metadata import keeps the unlocked read above. OAuth
// state import locks this grant row after the connection row and does not
// take the connection advisory lock.
export async function lockEffectiveScopes(
  tx: TransactionSql,
  actor: ScopeActor,
  projectId: string,
): Promise<string[] | null> {
  const rows = await tx<{ scopes: string[] }[]>`
    SELECT scopes FROM service_grants
    WHERE service_id = ${actor.serviceId} AND project_id = ${projectId}
    FOR UPDATE
  `;
  const grantScopes = rows[0]?.scopes;
  if (!grantScopes) return null;
  return actor.scopes.filter((scope) => grantScopes.includes(scope));
}

export async function openGrantFence(tx: TransactionSql): Promise<void> {
  await tx`savepoint connect_grant_fence`;
}

export async function releaseGrantFence(tx: TransactionSql): Promise<void> {
  await tx`rollback to savepoint connect_grant_fence`;
}

export function scopeDenial(
  effective: string[] | null,
  scope: string,
): "project_not_granted" | "insufficient_scope" | null {
  if (!effective) return "project_not_granted";
  if (!effective.includes(scope)) return "insufficient_scope";
  return null;
}
