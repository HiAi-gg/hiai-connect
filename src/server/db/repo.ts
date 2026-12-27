import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { TransactionSql } from "postgres";

import { HttpError, isUniqueViolation } from "../errors.js";
import type { ServiceId } from "../providers/catalog.js";
import type { Database } from "./client.js";
import {
  auditEvents,
  connections,
  importRows,
  oauthStates,
  projects,
  serviceGrants,
} from "./schema.js";
import type { BoundResources, PublicConnection } from "./types.js";

type ProjectRow = typeof projects.$inferSelect;
type GrantRow = typeof serviceGrants.$inferSelect;
type ConnectionRow = typeof connections.$inferSelect;

export async function insertProject(
  database: Database,
  input: {
    sourceService: string;
    sourceTenant: string;
    sourceProjectId?: string;
    displayName: string;
  },
): Promise<ProjectRow> {
  const id = randomUUID();
  try {
    const inserted = await database.db
      .insert(projects)
      .values({
        id,
        sourceService: input.sourceService,
        sourceTenant: input.sourceTenant,
        sourceProjectId: input.sourceProjectId ?? id,
        displayName: input.displayName,
      })
      .returning();
    const row = inserted[0];
    if (!row) throw new HttpError(500, "internal_error");
    return row;
  } catch (error) {
    if (isUniqueViolation(error)) throw new HttpError(409, "source_project_exists");
    throw error;
  }
}

export async function findProject(database: Database, id: string): Promise<ProjectRow | undefined> {
  const rows = await database.db.select().from(projects).where(eq(projects.id, id)).limit(1);
  return rows[0];
}

export async function listProjects(database: Database): Promise<ProjectRow[]> {
  return database.db.select().from(projects);
}

export async function insertGrant(
  database: Database,
  input: { serviceId: string; projectId: string; scopes: string[] },
): Promise<GrantRow> {
  try {
    const inserted = await database.db
      .insert(serviceGrants)
      .values({
        id: randomUUID(),
        serviceId: input.serviceId,
        projectId: input.projectId,
        scopes: input.scopes,
      })
      .returning();
    const row = inserted[0];
    if (!row) throw new HttpError(500, "internal_error");
    return row;
  } catch (error) {
    if (isUniqueViolation(error)) throw new HttpError(409, "grant_exists");
    throw error;
  }
}

export async function updateGrant(
  database: Database,
  input: { serviceId: string; projectId: string; scopes: string[] },
): Promise<GrantRow> {
  const existing = await findGrant(database, input.serviceId, input.projectId);
  if (!existing) throw new HttpError(404, "grant_not_found");
  const updated = await database.db
    .update(serviceGrants)
    .set({ scopes: input.scopes })
    .where(eq(serviceGrants.id, existing.id))
    .returning();
  const row = updated[0];
  if (!row) throw new HttpError(500, "internal_error");
  return row;
}

export async function deleteGrant(
  database: Database,
  serviceId: string,
  projectId: string,
): Promise<GrantRow> {
  const existing = await findGrant(database, serviceId, projectId);
  if (!existing) throw new HttpError(404, "grant_not_found");
  await database.db.delete(serviceGrants).where(eq(serviceGrants.id, existing.id));
  return existing;
}

type GrantActor = { serviceId: string; scopes: readonly string[] };

async function assertProjectWrite(
  tx: TransactionSql,
  actor: GrantActor,
  projectId: string,
): Promise<void> {
  const rows = await tx<{ scopes: string[] }[]>`
    SELECT scopes FROM service_grants
    WHERE service_id = ${actor.serviceId} AND project_id = ${projectId}
    FOR UPDATE
  `;
  const grantScopes = rows[0]?.scopes;
  if (!grantScopes) throw new HttpError(403, "project_not_granted");
  const effective = actor.scopes.filter((scope) => grantScopes.includes(scope));
  requireScope(effective, "projects.write");
}

function grantFrom(row: {
  id: string;
  service_id: string;
  project_id: string;
  scopes: string[];
  created_at: Date | string;
}): GrantRow {
  return {
    id: row.id,
    serviceId: row.service_id,
    projectId: row.project_id,
    scopes: row.scopes,
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
  };
}

export async function insertGrantAuthorized(
  database: Database,
  actor: GrantActor,
  input: { serviceId: string; projectId: string; scopes: string[] },
): Promise<GrantRow> {
  try {
    return await database.sql.begin(async (tx) => {
      await assertProjectWrite(tx, actor, input.projectId);
      const inserted = await tx<
        {
          id: string;
          service_id: string;
          project_id: string;
          scopes: string[];
          created_at: Date | string;
        }[]
      >`
        INSERT INTO service_grants (id, service_id, project_id, scopes)
        VALUES (${randomUUID()}, ${input.serviceId}, ${input.projectId}, ${input.scopes})
        RETURNING id, service_id, project_id, scopes, created_at
      `;
      const row = inserted[0];
      if (!row) throw new HttpError(500, "internal_error");
      return grantFrom(row);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new HttpError(409, "grant_exists");
    throw error;
  }
}

export async function updateGrantAuthorized(
  database: Database,
  actor: GrantActor,
  input: { serviceId: string; projectId: string; scopes: string[] },
): Promise<GrantRow> {
  return database.sql.begin(async (tx) => {
    await assertProjectWrite(tx, actor, input.projectId);
    const updated = await tx<
      {
        id: string;
        service_id: string;
        project_id: string;
        scopes: string[];
        created_at: Date | string;
      }[]
    >`
      UPDATE service_grants
      SET scopes = ${input.scopes}
      WHERE service_id = ${input.serviceId} AND project_id = ${input.projectId}
      RETURNING id, service_id, project_id, scopes, created_at
    `;
    const row = updated[0];
    if (!row) throw new HttpError(404, "grant_not_found");
    return grantFrom(row);
  });
}

export async function deleteGrantAuthorized(
  database: Database,
  actor: GrantActor,
  serviceId: string,
  projectId: string,
): Promise<GrantRow> {
  return database.sql.begin(async (tx) => {
    await assertProjectWrite(tx, actor, projectId);
    const existing = await tx<
      {
        id: string;
        service_id: string;
        project_id: string;
        scopes: string[];
        created_at: Date | string;
      }[]
    >`
      DELETE FROM service_grants
      WHERE service_id = ${serviceId} AND project_id = ${projectId}
      RETURNING id, service_id, project_id, scopes, created_at
    `;
    const row = existing[0];
    if (!row) throw new HttpError(404, "grant_not_found");
    return grantFrom(row);
  });
}

export async function findGrant(
  database: Database,
  serviceId: string,
  projectId: string,
): Promise<GrantRow | undefined> {
  const rows = await database.db
    .select()
    .from(serviceGrants)
    .where(and(eq(serviceGrants.serviceId, serviceId), eq(serviceGrants.projectId, projectId)))
    .limit(1);
  return rows[0];
}

export async function insertConnection(
  database: Database,
  input: {
    id: string;
    projectId: string;
    provider: string;
    authKind: string;
    status: string;
    displayName: string | null;
    externalAccountId: string | null;
    scopes: string[];
    capabilities: string[];
    health: string;
    tokenExpiresAt: Date | null;
    keyVersion: number | null;
    legacyExternalId: string | null;
    legacyPostizId: string | null;
    sourceAccountId: string | null;
    sourceService: string | null;
    sourceTenant: string | null;
    callbackPath: string | null;
    boundResources: BoundResources;
    ciphertext: string | null;
    iv: string | null;
    wrappedDek: string | null;
    wrapIv: string | null;
    dekAlgorithm: string | null;
    credentialPurpose: string | null;
  },
): Promise<ConnectionRow> {
  const now = new Date();
  const inserted = await database.db
    .insert(connections)
    .values({
      refreshGeneration: 0,
      createdAt: now,
      updatedAt: now,
      ...input,
    })
    .returning();
  const row = inserted[0];
  if (!row) throw new HttpError(500, "internal_error");
  return row;
}

export async function findConnection(
  database: Database,
  id: string,
): Promise<ConnectionRow | undefined> {
  const rows = await database.db.select().from(connections).where(eq(connections.id, id)).limit(1);
  return rows[0];
}

export async function listConnections(
  database: Database,
  projectId: string,
): Promise<ConnectionRow[]> {
  return database.db.select().from(connections).where(eq(connections.projectId, projectId));
}

export async function insertAudit(
  database: Database,
  input: {
    actorService: string | null;
    actorId?: string | null;
    projectId: string | null;
    connectionId: string | null;
    action: string;
    classification?: string;
    correlationId?: string;
  },
): Promise<void> {
  await database.db.insert(auditEvents).values({
    id: randomUUID(),
    actorService: input.actorService,
    actorId: input.actorId ?? null,
    projectId: input.projectId,
    connectionId: input.connectionId,
    action: input.action,
    classification: input.classification ?? null,
    correlationId: input.correlationId ?? null,
  });
}

export async function countImportRows(database: Database): Promise<number> {
  const rows = await database.db.select().from(importRows);
  return rows.length;
}

export async function countConnections(database: Database): Promise<number> {
  const rows = await database.db.select().from(connections);
  return rows.length;
}

export async function findImportByKey(database: Database, idempotencyKey: string) {
  const rows = await database.db
    .select()
    .from(importRows)
    .where(eq(importRows.idempotencyKey, idempotencyKey))
    .limit(1);
  return rows[0];
}

export function toPublicConnection(row: ConnectionRow): PublicConnection {
  return {
    id: row.id,
    projectId: row.projectId,
    provider: row.provider,
    authKind: row.authKind,
    status: row.status,
    displayName: row.displayName,
    externalAccountId: row.externalAccountId,
    scopes: row.scopes,
    verifiedScopes: row.verifiedScopes,
    capabilities: row.capabilities,
    health: row.health,
    tokenExpiresAt: row.tokenExpiresAt ? row.tokenExpiresAt.toISOString() : null,
    keyVersion: row.keyVersion,
    legacyExternalId: row.legacyExternalId,
    legacyPostizId: row.legacyPostizId,
    sourceAccountId: row.sourceAccountId,
    sourceService: row.sourceService,
    sourceTenant: row.sourceTenant,
    callbackPath: row.callbackPath,
    boundResources: row.boundResources,
    refreshGeneration: row.refreshGeneration,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toPublicProject(row: ProjectRow) {
  return {
    id: row.id,
    sourceService: row.sourceService,
    sourceTenant: row.sourceTenant,
    sourceProjectId: row.sourceProjectId,
    displayName: row.displayName,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function requireActorProject(
  database: Database,
  actor: { serviceId: ServiceId; scopes: string[] },
  projectId: string,
): Promise<{ project: ProjectRow; scopes: string[] }> {
  const project = await findProject(database, projectId);
  if (!project) throw new HttpError(404, "project_not_found");
  const grant = await findGrant(database, actor.serviceId, projectId);
  if (!grant) throw new HttpError(403, "project_not_granted");
  const scopes = actor.scopes.filter((scope) => grant.scopes.includes(scope));
  return { project, scopes };
}

export function requireScope(scopes: readonly string[], scope: string): void {
  if (!scopes.includes(scope)) throw new HttpError(403, "insufficient_scope");
}

export { oauthStates };
