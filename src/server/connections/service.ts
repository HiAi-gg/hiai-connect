import { randomUUID } from "node:crypto";
import type { TransactionSql } from "postgres";
import type { VerifiedActor } from "../auth/jwt.js";
import { openCredential, sealCredential } from "../credentials/store.js";
import { lockEffectiveScopes, scopeDenial } from "../db/authority.js";
import { withConnectionLock } from "../db/lock.js";
import {
  findConnection,
  insertAudit,
  insertConnection,
  listConnections,
  requireActorProject,
  requireScope,
  toPublicConnection,
} from "../db/repo.js";
import type {
  BoundResources,
  CredentialBlob,
  PublicConnection,
  RawConnection,
} from "../db/types.js";
import type { AppDeps } from "../deps.js";
import { HttpError } from "../errors.js";
import { optionalString, rejectUnknown, requireString } from "../http/body.js";
import { type OutboundRequest, sendOutbound } from "../http/transport.js";
import { basicAuthorization } from "../oauth/client-auth.js";
import { BLUESKY_HANDLE } from "../operations/bluesky.js";
import { operationsForProvider } from "../operations/fixed.js";
import { REST_PROVIDERS } from "../operations/rest.js";
import { LINKEDIN_AUTHOR } from "../operations/social-exec.js";
import {
  GOOGLE_SCOPE_ALLOWLIST,
  isPendingProvider,
  mappedAuthKind,
  X_REVOKE_URL,
  X_SCOPE_ALLOWLIST,
} from "../providers/catalog.js";
import { isSocialOauthProvider, socialScopeAllowlist } from "../providers/social.js";

const CREATE_KEYS = [
  "projectId",
  "provider",
  "authKind",
  "displayName",
  "externalAccountId",
  "scopes",
  "boundResources",
  "credentials",
  "tokenExpiresAt",
  "legacyExternalId",
  "legacyPostizId",
  "sourceAccountId",
  "sourceService",
  "sourceTenant",
] as const;

const CREDENTIAL_KEYS = [
  "apiKey",
  "fallbackApiKey",
  "clientId",
  "clientSecret",
  "refreshToken",
  "accessToken",
  "developerToken",
] as const;
const BOUND_KEYS = [
  "adAccountId",
  "customerId",
  "propertyId",
  "hostFilter",
  "accountId",
  "containerId",
  "externalAccountId",
  "loginCustomerId",
  "resource",
] as const;

export async function createConnection(
  deps: AppDeps,
  actor: VerifiedActor,
  body: Record<string, unknown>,
  correlationId: string,
): Promise<PublicConnection> {
  rejectUnknown(body, CREATE_KEYS);
  const projectId = requireString(body, "projectId", 80);
  const provider = requireString(body, "provider", 64);
  const authKind = requireString(body, "authKind", 64);
  const access = await requireActorProject(deps.database, actor, projectId);
  requireScope(access.scopes, "connections.write");
  if (isPendingProvider(provider)) throw new HttpError(409, "provider_pending");
  const credentials = readCredentials(body);
  const boundResources = readBound(body);
  const blob = buildBlob(provider, authKind, credentials, boundResources);
  const id = randomUUID();
  const envelope = sealCredential(
    deps.config,
    { projectId, connectionId: id, purpose: "credential" },
    blob,
  );
  const row = await insertConnection(deps.database, {
    id,
    projectId,
    provider,
    authKind,
    status: "active",
    displayName: optionalString(body, "displayName") ?? null,
    externalAccountId: optionalString(body, "externalAccountId", 200) ?? null,
    scopes: readScopes(provider, body),
    capabilities: capabilitiesFor(provider, authKind),
    health: "unknown",
    tokenExpiresAt: readExpiry(body),
    keyVersion: envelope.keyVersion,
    legacyExternalId: optionalString(body, "legacyExternalId", 200) ?? null,
    legacyPostizId: optionalString(body, "legacyPostizId", 200) ?? null,
    sourceAccountId: optionalString(body, "sourceAccountId", 200) ?? null,
    sourceService: optionalString(body, "sourceService", 64) ?? null,
    sourceTenant: optionalString(body, "sourceTenant", 200) ?? null,
    callbackPath: null,
    boundResources,
    ciphertext: envelope.ciphertext,
    iv: envelope.iv,
    wrappedDek: envelope.wrappedDek,
    wrapIv: envelope.wrapIv,
    dekAlgorithm: envelope.algorithm,
    credentialPurpose: "credential",
  });
  if (row.id !== id) {
    throw new HttpError(500, "internal_error");
  }
  await insertAudit(deps.database, {
    actorService: actor.serviceId,
    actorId: actor.actorId,
    projectId,
    connectionId: row.id,
    action: "connection.create",
    correlationId,
  });
  return toPublicConnection(row);
}

export async function listProjectConnections(
  deps: AppDeps,
  actor: VerifiedActor,
  projectId: string,
): Promise<PublicConnection[]> {
  const access = await requireActorProject(deps.database, actor, projectId);
  requireScope(access.scopes, "connections.read");
  const rows = await listConnections(deps.database, projectId);
  return rows.map(toPublicConnection);
}

export async function getConnection(
  deps: AppDeps,
  actor: VerifiedActor,
  connectionId: string,
): Promise<PublicConnection> {
  const row = await findConnection(deps.database, connectionId);
  if (!row) throw new HttpError(404, "connection_not_found");
  const access = await requireActorProject(deps.database, actor, row.projectId);
  requireScope(access.scopes, "connections.read");
  return toPublicConnection(row);
}

export async function reconnectConnection(
  deps: AppDeps,
  actor: VerifiedActor,
  connectionId: string,
  body: Record<string, unknown>,
  correlationId: string,
): Promise<PublicConnection> {
  rejectUnknown(body, ["credentials", "tokenExpiresAt"]);
  const expiresAt = readExpiry(body);
  const existing = await findConnection(deps.database, connectionId);
  if (!existing) throw new HttpError(404, "connection_not_found");
  const access = await requireActorProject(deps.database, actor, existing.projectId);
  requireScope(access.scopes, "connections.write");
  const credentials = readCredentials({ credentials: body.credentials });
  const blob = buildBlob(
    existing.provider,
    existing.authKind,
    credentials,
    existing.boundResources,
  );
  const envelope = sealCredential(
    deps.config,
    { projectId: existing.projectId, connectionId: existing.id, purpose: "credential" },
    blob,
  );
  const observedGeneration = existing.refreshGeneration;
  const now = deps.now();
  await withConnectionLock(deps.database, existing.id, async (tx, row) => {
    if (row.refresh_generation !== observedGeneration) {
      throw new HttpError(409, "authorization_stale");
    }
    const denial = scopeDenial(
      await lockEffectiveScopes(tx, actor, row.project_id),
      "connections.write",
    );
    if (denial) throw new HttpError(403, denial);
    const updated = await tx`
      UPDATE connections
      SET ciphertext = ${envelope.ciphertext},
          iv = ${envelope.iv},
          wrapped_dek = ${envelope.wrappedDek},
          wrap_iv = ${envelope.wrapIv},
          dek_algorithm = ${envelope.algorithm},
          credential_purpose = ${"credential"},
          key_version = ${envelope.keyVersion},
          status = ${"active"},
          health = ${"unknown"},
          token_expires_at = ${expiresAt?.toISOString() ?? null},
          refresh_generation = ${observedGeneration + 1},
          updated_at = ${now.toISOString()}
      WHERE id = ${row.id}
        AND refresh_generation = ${observedGeneration}
    `;
    if (updated.count !== 1) throw new HttpError(409, "authorization_stale");
  });
  const updated = await findConnection(deps.database, existing.id);
  if (!updated) throw new HttpError(404, "connection_not_found");
  await insertAudit(deps.database, {
    actorService: actor.serviceId,
    actorId: actor.actorId,
    projectId: existing.projectId,
    connectionId: existing.id,
    action: "connection.reconnect",
    correlationId,
  });
  return toPublicConnection(updated);
}

export async function revokeConnection(
  deps: AppDeps,
  actor: VerifiedActor,
  connectionId: string,
  correlationId: string,
): Promise<PublicConnection & { providerRevocation: ProviderRevocation }> {
  const existing = await findConnection(deps.database, connectionId);
  if (!existing) throw new HttpError(404, "connection_not_found");
  const access = await requireActorProject(deps.database, actor, existing.projectId);
  requireScope(access.scopes, "connections.revoke");
  const now = deps.now();
  let atProvider: OutboundRequest | null = null;
  await withConnectionLock(deps.database, existing.id, async (tx, row) => {
    const denial = scopeDenial(
      await lockEffectiveScopes(tx, actor, row.project_id),
      "connections.revoke",
    );
    if (denial) throw new HttpError(403, denial);
    atProvider = providerRevokeRequest(deps, row);
    await clearRevokedCredential(tx, row, now);
  });
  const providerRevocation = await revokeAtProvider(deps, atProvider);
  const updated = await findConnection(deps.database, existing.id);
  if (!updated) throw new HttpError(404, "connection_not_found");
  await insertAudit(deps.database, {
    actorService: actor.serviceId,
    actorId: actor.actorId,
    projectId: existing.projectId,
    connectionId: existing.id,
    action: "connection.revoke",
    classification: `provider:${providerRevocation}`,
    correlationId,
  });
  return { ...toPublicConnection(updated), providerRevocation };
}

type ProviderRevocation = "revoked" | "unsupported" | "failed";

/** X is the only connected provider here with a revoke call for the app. */
function providerRevokeRequest(deps: AppDeps, row: RawConnection): OutboundRequest | null {
  const client = deps.config.appCredentials.x;
  if (row.provider !== "x" || !client || !row.ciphertext) return null;
  const credential = openCredential(deps.config, row);
  if (credential.kind !== "oauth") return null;
  return {
    url: X_REVOKE_URL,
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: basicAuthorization(client.clientId, client.clientSecret),
    },
    body: new URLSearchParams({
      token: credential.accessToken,
      token_type_hint: "access_token",
    }).toString(),
    timeoutMs: deps.config.refreshTimeoutMs,
    allowedHosts: [new URL(X_REVOKE_URL).host],
  };
}

/** The local copy is already gone. A failure here only means the app must be removed by hand. */
async function revokeAtProvider(
  deps: AppDeps,
  request: OutboundRequest | null,
): Promise<ProviderRevocation> {
  if (!request) return "unsupported";
  try {
    const answer = await sendOutbound(request, deps);
    return answer.status >= 200 && answer.status < 300 ? "revoked" : "failed";
  } catch {
    return "failed";
  }
}

export async function revokeLocked(deps: AppDeps, connectionId: string): Promise<void> {
  const now = deps.now();
  await withConnectionLock(deps.database, connectionId, async (tx, row) => {
    await clearRevokedCredential(tx, row, now);
  });
}

async function clearRevokedCredential(
  tx: TransactionSql,
  row: RawConnection,
  now: Date,
): Promise<void> {
  const updated = await tx`
    UPDATE connections
    SET ciphertext = NULL,
        iv = NULL,
        wrapped_dek = NULL,
        wrap_iv = NULL,
        dek_algorithm = NULL,
        credential_purpose = NULL,
        key_version = NULL,
        token_expires_at = NULL,
        status = ${"revoked"},
        health = ${"revoked"},
        refresh_generation = ${row.refresh_generation + 1},
        updated_at = ${now.toISOString()}
    WHERE id = ${row.id}
      AND refresh_generation = ${row.refresh_generation}
  `;
  if (updated.count !== 1) throw new HttpError(409, "refresh_conflict");
}

function readCredentials(body: Record<string, unknown>): Record<string, unknown> {
  const credentials = body.credentials;
  if (!credentials || typeof credentials !== "object" || Array.isArray(credentials)) {
    throw new HttpError(400, "invalid_payload");
  }
  const record = credentials as Record<string, unknown>;
  rejectUnknown(record, CREDENTIAL_KEYS);
  return record;
}

/** Known expiry of an access token that another store issued. Without it, the first use renews. */
function readExpiry(body: Record<string, unknown>): Date | null {
  const raw = optionalString(body, "tokenExpiresAt", 40);
  if (!raw) return null;
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) throw new HttpError(400, "invalid_payload");
  return date;
}

function readBound(body: Record<string, unknown>): BoundResources {
  if (!("boundResources" in body) || body.boundResources === undefined) return {};
  const value = body.boundResources;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "invalid_payload");
  }
  const record = value as Record<string, unknown>;
  rejectUnknown(record, BOUND_KEYS);
  const bound: BoundResources = {};
  for (const key of BOUND_KEYS) {
    if (!(key in record)) continue;
    const entry = record[key];
    if (typeof entry !== "string" || entry.length === 0 || entry.length > 200) {
      throw new HttpError(400, "invalid_payload");
    }
    bound[key] = entry;
  }
  return bound;
}

function readScopes(provider: string, body: Record<string, unknown>): string[] {
  if (!("scopes" in body) || body.scopes === undefined) return [];
  const scopes = body.scopes;
  if (!Array.isArray(scopes) || scopes.some((scope) => typeof scope !== "string")) {
    throw new HttpError(400, "invalid_payload");
  }
  const values = scopes as string[];
  const googleFamily = provider === "google" || provider === "google_ads" || provider === "ga4";
  const allowlist = googleFamily
    ? GOOGLE_SCOPE_ALLOWLIST
    : provider === "x"
      ? X_SCOPE_ALLOWLIST
      : socialScopeAllowlist(provider);
  if (
    provider === "chatgpt_ads" ||
    provider === "telegram" ||
    provider === "sociavault" ||
    provider === "hikerapi" ||
    provider === "youtube_data" ||
    provider === "bluesky" ||
    Object.hasOwn(REST_PROVIDERS, provider)
  ) {
    if (values.length > 0) throw new HttpError(400, "invalid_payload");
    return [];
  }
  if (values.some((scope) => !(allowlist as readonly string[]).includes(scope))) {
    throw new HttpError(400, "invalid_payload");
  }
  return values;
}

function buildBlob(
  provider: string,
  authKind: string,
  credentials: Record<string, unknown>,
  bound: BoundResources,
): CredentialBlob {
  if (provider !== "hikerapi" && credentials.fallbackApiKey !== undefined) {
    throw new HttpError(400, "invalid_payload");
  }
  if (provider !== "google_ads" && credentials.developerToken !== undefined) {
    throw new HttpError(400, "invalid_payload");
  }
  if (provider === "chatgpt_ads") {
    if (authKind !== "api_key") throw new HttpError(400, "auth_kind_not_supported");
    const apiKey = credentials.apiKey;
    if (typeof apiKey !== "string" || apiKey.length < 8 || apiKey.length > 500) {
      throw new HttpError(400, "invalid_payload");
    }
    if (!bound.adAccountId) throw new HttpError(400, "resource_not_bound");
    return { kind: "api_key", apiKey };
  }
  if (provider === "google" && authKind === "authorized_user") {
    return authorizedUser(credentials, false);
  }
  if (provider === "google_ads") {
    if (authKind !== "authorized_user") throw new HttpError(400, "auth_kind_not_supported");
    requireDigits(bound.customerId, 10);
    if (bound.loginCustomerId) requireDigits(bound.loginCustomerId, 10);
    return authorizedUser(credentials, true);
  }
  if (provider === "ga4") {
    if (authKind !== "authorized_user") throw new HttpError(400, "auth_kind_not_supported");
    if (!bound.propertyId || !/^\d{1,20}$/.test(bound.propertyId)) {
      throw new HttpError(400, "resource_not_bound");
    }
    return authorizedUser(credentials, false);
  }
  if (
    provider === "telegram" ||
    provider === "sociavault" ||
    provider === "hikerapi" ||
    provider === "youtube_data"
  ) {
    if (authKind !== "api_key") throw new HttpError(400, "auth_kind_not_supported");
    if (provider === "telegram" && (!bound.accountId || !/^-?\d{1,20}$/.test(bound.accountId))) {
      throw new HttpError(400, "resource_not_bound");
    }
    const apiKey = requiredSecret(credentials, "apiKey");
    const fallback =
      provider === "hikerapi" ? optionalSecret(credentials, "fallbackApiKey") : undefined;
    return { kind: "api_key", apiKey, ...(fallback ? { fallbackApiKey: fallback } : {}) };
  }
  if (provider === "bluesky" || Object.hasOwn(REST_PROVIDERS, provider)) {
    if (authKind !== "api_key") throw new HttpError(400, "auth_kind_not_supported");
    const rule = REST_PROVIDERS[provider]?.resource;
    const fits =
      provider === "bluesky"
        ? BLUESKY_HANDLE.test(bound.accountId ?? "")
        : !rule || rule.pattern.test(bound.resource ?? "");
    if (!fits) throw new HttpError(400, "resource_not_bound");
    return { kind: "api_key", apiKey: requiredSecret(credentials, "apiKey") };
  }
  if (provider === "x" || isSocialOauthProvider(provider)) {
    if (authKind !== "oauth") throw new HttpError(400, "auth_kind_not_supported");
    assertSocialAccount(provider, bound.accountId);
    const accessToken = requiredSecret(credentials, "accessToken");
    const refreshToken = optionalSecret(credentials, "refreshToken");
    return { kind: "oauth", accessToken, ...(refreshToken ? { refreshToken } : {}) };
  }
  if (authKind === "service_account" || authKind === "bot_token") {
    throw new HttpError(400, "auth_kind_not_supported");
  }
  throw new HttpError(400, "auth_kind_not_supported");
}

function authorizedUser(
  credentials: Record<string, unknown>,
  allowLegacyDeveloperToken: boolean,
): CredentialBlob {
  const clientId = requiredSecret(credentials, "clientId");
  const clientSecret = requiredSecret(credentials, "clientSecret");
  const refreshToken = requiredSecret(credentials, "refreshToken");
  const accessToken = optionalSecret(credentials, "accessToken");
  const developerToken = optionalSecret(credentials, "developerToken");
  if (!allowLegacyDeveloperToken && credentials.developerToken !== undefined) {
    throw new HttpError(400, "invalid_payload");
  }
  return {
    kind: "authorized_user",
    clientId,
    clientSecret,
    refreshToken,
    ...(accessToken ? { accessToken } : {}),
    ...(developerToken ? { developerToken } : {}),
  };
}

function assertSocialAccount(provider: string, accountId: string | undefined): void {
  const patterns: Record<string, RegExp> = {
    x: /^\d{1,32}$/,
    instagram: /^\d{1,32}$/,
    facebook: /^\d{1,32}$/,
    threads: /^\d{1,32}$/,
    linkedin: LINKEDIN_AUTHOR,
    pinterest: /^[\w-]{1,64}$/,
    tiktok: /^[\w.-]{1,128}$/,
    youtube: /^[\w-]{1,64}$/,
  };
  const pattern = patterns[provider];
  if (!pattern || !accountId || !pattern.test(accountId)) {
    throw new HttpError(400, "resource_not_bound");
  }
}

function requireDigits(value: string | undefined, length: number): void {
  if (!value || !new RegExp(`^\\d{${length}}$`).test(value)) {
    throw new HttpError(400, "resource_not_bound");
  }
}

function requiredSecret(credentials: Record<string, unknown>, key: string): string {
  const value = credentials[key];
  if (typeof value !== "string" || value.length < 4 || value.length > 4000) {
    throw new HttpError(400, "invalid_payload");
  }
  return value;
}

function optionalSecret(credentials: Record<string, unknown>, key: string): string | undefined {
  if (!(key in credentials) || credentials[key] === undefined) return undefined;
  return requiredSecret(credentials, key);
}

function capabilitiesFor(provider: string, authKind: string): string[] {
  if (provider === "chatgpt_ads") {
    return [
      "chatgpt_ads.ad_account",
      "chatgpt_ads.campaigns",
      "chatgpt_ads.conversions_pixels",
      "chatgpt_ads.conversions_event_settings",
      "chatgpt_ads.ad_account_spend_limit_windows",
    ];
  }
  if (provider === "google" && authKind === "authorized_user") return ["oauth.refresh"];
  return operationsForProvider(provider);
}

export async function insertMappedConnection(
  deps: AppDeps,
  input: {
    projectId: string;
    provider: string;
    legacyExternalId: string | null;
    legacyPostizId: string | null;
    sourceAccountId: string;
    sourceService: string;
    sourceTenant: string;
    boundResources: BoundResources;
    externalAccountId: string | null;
  },
): Promise<PublicConnection> {
  const row = await insertConnection(deps.database, {
    id: randomUUID(),
    projectId: input.projectId,
    provider: input.provider,
    authKind: mappedAuthKind(input.provider),
    status: "mapped",
    displayName: null,
    externalAccountId: input.externalAccountId,
    scopes: [],
    capabilities: [],
    health: "unconfigured",
    tokenExpiresAt: null,
    keyVersion: null,
    legacyExternalId: input.legacyExternalId,
    legacyPostizId: input.legacyPostizId,
    sourceAccountId: input.sourceAccountId,
    sourceService: input.sourceService,
    sourceTenant: input.sourceTenant,
    callbackPath: null,
    boundResources: input.boundResources,
    ciphertext: null,
    iv: null,
    wrappedDek: null,
    wrapIv: null,
    dekAlgorithm: null,
    credentialPurpose: null,
  });
  return toPublicConnection(row);
}
