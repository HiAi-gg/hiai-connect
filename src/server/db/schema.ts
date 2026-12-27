import { integer, jsonb, pgTable, text, timestamp, unique } from "drizzle-orm/pg-core";

import type { BoundResources } from "./types.js";

export const projects = pgTable(
  "projects",
  {
    id: text("id").primaryKey(),
    sourceService: text("source_service").notNull(),
    sourceTenant: text("source_tenant").notNull(),
    sourceProjectId: text("source_project_id").notNull(),
    displayName: text("display_name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("projects_source_unique").on(
      table.sourceService,
      table.sourceTenant,
      table.sourceProjectId,
    ),
  ],
);

export const serviceGrants = pgTable(
  "service_grants",
  {
    id: text("id").primaryKey(),
    serviceId: text("service_id").notNull(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    scopes: text("scopes").array().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique("service_grants_unique").on(table.serviceId, table.projectId)],
);

export const connections = pgTable("connections", {
  id: text("id").primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  authKind: text("auth_kind").notNull(),
  status: text("status").notNull(),
  displayName: text("display_name"),
  externalAccountId: text("external_account_id"),
  scopes: text("scopes").array().notNull(),
  capabilities: text("capabilities").array().notNull(),
  health: text("health").notNull(),
  tokenExpiresAt: timestamp("token_expires_at", { withTimezone: true }),
  keyVersion: integer("key_version"),
  legacyExternalId: text("legacy_external_id"),
  legacyPostizId: text("legacy_postiz_id"),
  sourceAccountId: text("source_account_id"),
  sourceService: text("source_service"),
  sourceTenant: text("source_tenant"),
  callbackPath: text("callback_path"),
  boundResources: jsonb("bound_resources").$type<BoundResources>().notNull(),
  ciphertext: text("ciphertext"),
  iv: text("iv"),
  wrappedDek: text("wrapped_dek"),
  wrapIv: text("wrap_iv"),
  dekAlgorithm: text("dek_algorithm"),
  credentialPurpose: text("credential_purpose"),
  refreshGeneration: integer("refresh_generation").notNull(),
  verifiedScopes: text("verified_scopes").array().notNull().default([]),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const oauthStates = pgTable("oauth_states", {
  id: text("id").primaryKey(),
  stateHash: text("state_hash").notNull().unique(),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  connectionId: text("connection_id").references(() => connections.id, { onDelete: "cascade" }),
  actorService: text("actor_service").notNull(),
  provider: text("provider").notNull(),
  returnUrl: text("return_url").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  pkceCiphertext: text("pkce_ciphertext"),
  pkceIv: text("pkce_iv"),
  pkceWrappedDek: text("pkce_wrapped_dek"),
  pkceWrapIv: text("pkce_wrap_iv"),
  pkceKeyVersion: integer("pkce_key_version"),
  connectionGeneration: integer("connection_generation").notNull().default(0),
  actorId: text("actor_id"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const importRows = pgTable("import_rows", {
  id: text("id").primaryKey(),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  sourceService: text("source_service").notNull(),
  sourceTenant: text("source_tenant").notNull(),
  sourceAccountId: text("source_account_id").notNull(),
  provider: text("provider").notNull(),
  projectId: text("project_id"),
  connectionId: text("connection_id"),
  status: text("status").notNull(),
  unresolvedReason: text("unresolved_reason"),
  legacyExternalId: text("legacy_external_id"),
  legacyPostizId: text("legacy_postiz_id"),
  externalAccountId: text("external_account_id"),
  boundResources: jsonb("bound_resources").$type<BoundResources>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const auditEvents = pgTable("audit_events", {
  id: text("id").primaryKey(),
  actorService: text("actor_service"),
  actorId: text("actor_id"),
  projectId: text("project_id"),
  connectionId: text("connection_id"),
  action: text("action").notNull(),
  classification: text("classification"),
  correlationId: text("correlation_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
